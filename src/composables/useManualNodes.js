// FILE: src/composables/useManualNodes.js
import { ref, computed, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useDataStore } from '../stores/useDataStore.js';
import { useSettingsStore } from '../stores/settings.js';
import { useToastStore } from '../stores/toast.js'; // Restored
import { extractNodeName, extractHostAndPort } from '../lib/utils.js';
import { pingNode } from '../utils/ping.js';
import { filterManualNodes, isManualNodeEntry } from './manual-nodes/filters.js';
import { readRawPreference, writeRawPreference } from '../utils/local-preference.js';
import { buildDedupPlan as buildDedupPlanCore } from './manual-nodes/dedup.js';
import { buildAutoSortedSubscriptions } from './manual-nodes/sorting.js';
import {
    collectManualNodeGroups,
    buildGroupedManualNodes,
    normalizeManualNodeGroupName,
} from './manual-nodes/groups.js';
import { t } from '../i18n/index.js';
import {
    runNodeCheck,
    cancelInspectionTask,
    fetchInspectionNodes,
    fetchNodeInspectionSettings,
} from '../lib/node-inspection-api.js';
import {
    chunkCheckNodes,
    intelFromEntryResult,
    intelFromAvailabilityResult,
    mergeNodeIntel,
    realCheckerStatus,
} from '../utils/node-inspection.js';

export function useManualNodes(markDirty) {
    const { showToast } = useToastStore();
    const dataStore = useDataStore();
    const settingsStore = useSettingsStore();
    const { subscriptions: allSubscriptions } = storeToRefs(dataStore);

    // Manual Nodes are items in subscriptions that are NOT http/https
    // We filter from the shared store state
    // [FIX] 添加更严格的验证,确保只识别有效的手工节点
    // 后端检测结果（nodeId -> intel）：后端检测状态是真相源，前端只做展示合并，
    // 不写回订阅数据、不触发未保存标记；节点自带 intel（旧数据）作底。
    const intelByNodeId = ref({});
    const manualNodes = computed(() => {
        return (allSubscriptions.value || []).filter(isManualNodeEntry).map((node) => {
            const intel = intelByNodeId.value[node.id];
            return intel ? { ...node, intel: { ...(node.intel || {}), ...intel } } : node;
        });
    });

    const manualNodesCurrentPage = ref(1);
    // 走共享助手：站点存储被禁用时裸读会抛 SecurityError，导致整个组合式函数起不来
    const manualNodesPerPage = ref(parseInt(readRawPreference('manualNodesPPS'), 10) || 24);
    const searchTerm = ref('');

    watch(manualNodesPerPage, (newVal) => {
        writeRawPreference('manualNodesPPS', newVal);
        manualNodesCurrentPage.value = 1;
    });

    const activeGroupFilter = ref(null); // null = all, or group name string

    const filteredManualNodes = computed(() => {
        return filterManualNodes(manualNodes.value, searchTerm.value, activeGroupFilter.value);
    });

    const manualNodesTotalPages = computed(() => {
        if (manualNodesPerPage.value === -1) return 1; // All
        return Math.ceil(filteredManualNodes.value.length / manualNodesPerPage.value);
    });

    const paginatedManualNodes = computed(() => {
        if (manualNodesPerPage.value === -1) return filteredManualNodes.value;
        const start = (manualNodesCurrentPage.value - 1) * manualNodesPerPage.value;
        const end = start + manualNodesPerPage.value;
        return filteredManualNodes.value.slice(start, end);
    });

    const enabledManualNodes = computed(() => manualNodes.value.filter((n) => n.enabled));

    function changeManualNodesPage(page) {
        let p = parseInt(page);
        if (isNaN(p)) p = 1;
        if (p < 1) p = 1;
        if (p > manualNodesTotalPages.value) p = manualNodesTotalPages.value;
        manualNodesCurrentPage.value = p;
    }

    function setGroupFilter(group) {
        activeGroupFilter.value = group;
        manualNodesCurrentPage.value = 1; // Reset to page 1
    }

    function batchUpdateGroup(nodeIds, groupName) {
        if (!nodeIds || nodeIds.length === 0) return;
        const normalizedGroupName = normalizeManualNodeGroupName(groupName);
        const idsSet = new Set(nodeIds);
        const updates = manualNodes.value
            .filter((n) => idsSet.has(n.id))
            .map((n) => {
                // Only update if changed after normalization
                if (normalizeManualNodeGroupName(n.group) === normalizedGroupName) return null;
                return { id: n.id, updates: { ...n, group: normalizedGroupName } };
            })
            .filter((u) => u);

        if (updates.length > 0) {
            updates.forEach(({ id, updates }) => {
                dataStore.updateSubscription(id, updates);
            });
            markDirty();
            showToast(
                t('manualNodes.movedToGroup', {
                    count: updates.length,
                    group: normalizedGroupName || t('manualNodes.defaultGroup'),
                }),
                'success'
            );
        }
    }

    function batchDeleteNodes(nodeIds) {
        if (!nodeIds || nodeIds.length === 0) return;
        // Confirmation moved to UI layer

        nodeIds.forEach((id) => {
            dataStore.removeSubscription(id);
        });
        // 清理组合订阅中对这些节点的引用
        dataStore.removeManualNodeFromProfiles(nodeIds);

        // Adjust pagination if needed
        if (paginatedManualNodes.value.length === 0 && manualNodesCurrentPage.value > 1) {
            manualNodesCurrentPage.value--;
        }

        markDirty();
        showToast(t('manualNodes.deletedCount', { count: nodeIds.length }), 'success');
    }

    function addNode(node) {
        const normalizedNode = {
            ...node,
            // 添加时间（可选字段，旧数据缺失时排序排最后；旧版代码忽略）
            createdAt: node.createdAt || new Date().toISOString(),
            isManualNode: true,
            group: normalizeManualNodeGroupName(node.group),
        };
        if (!normalizedNode.name) {
            normalizedNode.name = extractNodeName(normalizedNode.url);
        }
        // Add to shared store
        dataStore.addSubscription(normalizedNode);
        manualNodesCurrentPage.value = 1;
        markDirty();
    }

    function updateNode(updatedNode) {
        const normalizedNode = {
            ...updatedNode,
            group: normalizeManualNodeGroupName(updatedNode.group),
        };
        // Update in shared store
        dataStore.updateSubscription(normalizedNode.id, normalizedNode);
        markDirty();
    }

    // 重命名：只改 name，URL/凭据不变，稳定指纹（不含名称）与黑名单身份不受影响
    function renameNode(nodeId, name) {
        const trimmed = String(name || '')
            .trim()
            .slice(0, 120);
        if (!trimmed) return false;
        const node = manualNodes.value.find((n) => n.id === nodeId);
        if (!node || node.name === trimmed) return false;
        dataStore.updateSubscription(nodeId, { ...node, name: trimmed });
        markDirty();
        return true;
    }
    function batchRenameNodes(ids, { prefix = '', suffix = '', find = '', replace = '' } = {}) {
        let changed = 0;
        for (const id of ids || []) {
            const node = manualNodes.value.find((n) => n.id === id);
            if (!node) continue;
            let name = String(node.name || '');
            if (find) name = name.split(find).join(replace);
            name = `${prefix}${name}${suffix}`.trim().slice(0, 120);
            if (name && name !== node.name) {
                dataStore.updateSubscription(id, { ...node, name });
                changed++;
            }
        }
        if (changed) markDirty();
        return changed;
    }

    function deleteNode(nodeId) {
        dataStore.removeSubscription(nodeId);
        // 清理组合订阅中对该节点的引用
        dataStore.removeManualNodeFromProfiles(nodeId);
        if (paginatedManualNodes.value.length === 0 && manualNodesCurrentPage.value > 1) {
            manualNodesCurrentPage.value--;
        }
        markDirty();
    }

    function deleteAllNodes() {
        // Only remove proper manual nodes (not subscriptions)
        const idsToRemove = manualNodes.value.map((n) => n.id);

        // 如果没有节点，提示并返回
        if (idsToRemove.length === 0) {
            showToast(t('manualNodes.noNodesToDelete'), 'info');
            return;
        }

        idsToRemove.forEach((id) => dataStore.removeSubscription(id));
        // 清理组合订阅中对这些节点的引用
        dataStore.removeManualNodeFromProfiles(idsToRemove);

        manualNodesCurrentPage.value = 1;
        markDirty();
        showToast(t('manualNodes.clearedCount', { count: idsToRemove.length }), 'success');
    }

    function addNodesFromBulk(nodes, groupName = '') {
        const normalizedGroupName = normalizeManualNodeGroupName(groupName);
        // Reverse insert so they appear in correct order when unshifted
        for (let i = nodes.length - 1; i >= 0; i--) {
            const node = { createdAt: new Date().toISOString(), ...nodes[i] };
            node.group = normalizeManualNodeGroupName(normalizedGroupName || node.group);
            dataStore.addSubscription(node);
        }
        markDirty();
    }

    const buildDedupPlan = () => buildDedupPlanCore(manualNodes.value);

    function applyDedupPlan(plan) {
        if (!plan || !plan.removeNodes || plan.removeNodes.length === 0) {
            showToast(t('manualNodes.noDuplicates'), 'info');
            return;
        }

        plan.removeNodes.forEach((node) => dataStore.removeSubscription(node.id));
        showToast(
            t('manualNodes.removedDuplicates', { count: plan.removeNodes.length }),
            'success'
        );
        markDirty();
        manualNodesCurrentPage.value = 1;
    }

    function deduplicateNodes() {
        const plan = buildDedupPlan();
        applyDedupPlan(plan);
    }

    function autoSortNodes() {
        // Sort logic requires replacing the list.
        // Since manual nodes are part of a larger list (subscriptions), we need to extract them, sort them,
        // and then potentially re-insert them or just update their order relative to themselves?
        // The store's 'subscriptions' array is mixed.
        // If we want to sort ONLY manual nodes but keep subscriptions in place...
        // It's complex because we don't track indices separately easily.
        // Approach: Extract all Manual Nodes, Sort them, Extract all Subscriptions (keep order),
        // Then Combine: [Subscriptions..., SortedManualNodes...]
        // This effectively moves all manual nodes to the bottom. This is acceptable/expected behavior.

        const mergedList = buildAutoSortedSubscriptions(
            allSubscriptions.value || [],
            manualNodes.value
        );

        // Update store with new order: Manual Nodes first, then Subscriptions
        dataStore.overwriteSubscriptions(mergedList);

        manualNodesCurrentPage.value = 1;
        markDirty();
    }

    /**
     * 按延迟排序：延迟低的在前。
     * - 只排序已测出延迟（status === 'ok'）的节点
     * - 未测出延迟/失败的节点排在最后（保持原有相对顺序）
     * - 与地区排序不同，这里只对节点重排，订阅源位置不受影响
     * @returns {boolean} 是否成功排序（无延迟数据时返回 false）
     */
    function sortNodesByLatency() {
        const results = pingResults.value || {};
        const hasAnyLatency = Object.values(results).some(
            (item) => item && item.status === 'ok' && Number.isFinite(item.latency)
        );
        if (!hasAnyLatency) return false;

        const nodes = [...manualNodes.value];
        const latencyOf = (node) => {
            const r = results[node.id];
            return r && r.status === 'ok' && Number.isFinite(r.latency) ? r.latency : Infinity;
        };

        nodes.sort((a, b) => {
            const la = latencyOf(a);
            const lb = latencyOf(b);
            if (la !== lb) return la - lb;
            // 延迟相同（或都未测出）时保持名称稳定排序
            return (a.name || '').localeCompare(b.name || '', 'zh-CN');
        });

        const otherItems = (allSubscriptions.value || []).filter(
            (item) => !nodes.some((n) => n.id === item.id)
        );
        dataStore.overwriteSubscriptions([...nodes, ...otherItems]);

        manualNodesCurrentPage.value = 1;
        markDirty();
        return true;
    }

    watch(searchTerm, (newValue, oldValue) => {
        if (newValue !== oldValue) {
            manualNodesCurrentPage.value = 1;
        }
    });

    function reorderManualNodes(newOrder) {
        const currentManualNodes = manualNodes.value;
        const reorderedVisibleNodes = [...(newOrder || [])];
        const newOrderIds = new Set(reorderedVisibleNodes.map((node) => node.id));
        const orderedManualNodes =
            newOrderIds.size > 0 && newOrderIds.size < currentManualNodes.length
                ? currentManualNodes.map((node) => {
                      if (!newOrderIds.has(node.id)) return node;
                      return reorderedVisibleNodes.shift();
                  })
                : reorderedVisibleNodes;

        // 1. Get all Subscriptions (to preserve them)
        const currentSubscriptions = (allSubscriptions.value || []).filter(
            (item) => item.url && /^https?:\/\//.test(item.url)
        );

        // 2. Combine Existing Subscriptions + New Ordered Manual Nodes
        // Logic: Manual Nodes at top, Subscriptions at bottom
        const mergedList = [...orderedManualNodes, ...currentSubscriptions];

        // 3. Update Store
        dataStore.overwriteSubscriptions(mergedList);

        // 4. Mark Dirty
        markDirty();
    }

    const manualNodeGroups = computed(() => {
        const customOrder = settingsStore.config.manualNodeGroupOrder || [];
        return collectManualNodeGroups(manualNodes.value, customOrder);
    });

    const groupedManualNodes = computed(() => {
        return buildGroupedManualNodes(filteredManualNodes.value, manualNodeGroups.value);
    });

    function renameGroup(oldName, newName) {
        const normalizedOldName = normalizeManualNodeGroupName(oldName);
        const normalizedNewName = normalizeManualNodeGroupName(newName);
        if (!normalizedOldName || !normalizedNewName || normalizedOldName === normalizedNewName)
            return;

        const nodesInGroup = manualNodes.value.filter(
            (n) => normalizeManualNodeGroupName(n.group) === normalizedOldName
        );
        nodesInGroup.forEach((node) => {
            dataStore.updateSubscription(node.id, { ...node, group: normalizedNewName });
        });

        // 同步更新自定义分组顺序
        const customOrder = settingsStore.config.manualNodeGroupOrder || [];
        const index = customOrder.indexOf(normalizedOldName);
        if (index !== -1) {
            const newOrder = [...customOrder];
            newOrder[index] = normalizedNewName;
            settingsStore.updateConfig({ manualNodeGroupOrder: newOrder });
        }

        markDirty();
    }

    function deleteGroup(groupName) {
        const normalizedGroupName = normalizeManualNodeGroupName(groupName);
        if (!normalizedGroupName) return;
        // Ungroup nodes (move to default)
        const nodesInGroup = manualNodes.value.filter(
            (n) => normalizeManualNodeGroupName(n.group) === normalizedGroupName
        );
        nodesInGroup.forEach((node) => {
            // Creating a copy logic is safe here as updateSubscription handles it
            const { group, ...rest } = node;
            dataStore.updateSubscription(node.id, { ...rest, group: '' }); // Set to empty string or remove property
        });

        // 从自定义分组顺序中移除
        const customOrder = settingsStore.config.manualNodeGroupOrder || [];
        const newOrder = customOrder.filter((g) => g !== normalizedGroupName);
        if (newOrder.length !== customOrder.length) {
            settingsStore.updateConfig({ manualNodeGroupOrder: newOrder });
        }

        markDirty();
    }

    function reorderGroups(newOrder) {
        // 保存用户自定义的分组顺序
        settingsStore.updateConfig({ manualNodeGroupOrder: newOrder });
        markDirty();
    }

    // --- 连通性测试 (Ping) ---
    const pingResults = ref({}); // { [nodeId]: { status: 'ok'|'error'|'timeout', latency: 120 } }
    const pingingNodes = ref(new Set());

    async function pingNodeId(nodeId) {
        if (pingingNodes.value.has(nodeId)) return;
        const node = manualNodes.value.find((n) => n.id === nodeId);
        if (!node) return;

        const { host, port } = extractHostAndPort(node.url);
        if (!host || !port) {
            pingResults.value[nodeId] = {
                status: 'error',
                latency: -1,
                message: t('manualNodes.parseAddressFailed'),
            };
            return;
        }

        pingingNodes.value.add(nodeId);
        pingResults.value = { ...pingResults.value, [nodeId]: { status: 'loading', latency: 0 } };

        try {
            // 由于 fetch ping 主要看 tcp 连通性，给个 3000ms 兜底即可
            const result = await pingNode(host, port, 3000);
            pingResults.value = { ...pingResults.value, [nodeId]: result };
        } catch (e) {
            pingResults.value = {
                ...pingResults.value,
                [nodeId]: { status: 'error', latency: -1 },
            };
        } finally {
            pingingNodes.value.delete(nodeId);
        }
    }

    // --- 后端节点检测（/api/node-inspection/check） ---
    // IP 质量=entry-ip；可用性=真实检测服务已配置时 real-proxy，否则 lightweight
    // （只证明入口可达，不冒充代理可用）；全部检测延迟=latency（轻量）。
    // 按分片顺序调用（每片一个独立请求、独立 Workers 子请求预算，
    // 见 utils/node-inspection.js 的 CHECK_CHUNK_SIZES），逐片回填
    // intel/延迟并更新进度；旧实现整批一次调用走服务端 waitUntil，
    // 约 10 节点耗尽免费版 50 子请求后任务卡死 running。
    const inspectionTask = ref(null);
    const inspectionBusy = ref('');
    let inspectionCancelRequested = false;

    function applyIntelPatch(nodeId, patch) {
        if (!nodeId || !patch) return;
        intelByNodeId.value = {
            ...intelByNodeId.value,
            [nodeId]: mergeNodeIntel(intelByNodeId.value[nodeId], patch),
        };
    }

    function applyCheckResults(type, nodes, results) {
        let ok = 0;
        let notConfigured = 0;
        let failed = 0;
        (results || []).forEach((result, index) => {
            const node = nodes[index];
            if (!node || !result) return;
            if (type === 'entry-ip') {
                applyIntelPatch(node.id, intelFromEntryResult(result));
                if (result.status === 'ok') ok += 1;
                else if (result.status === 'not-configured' || result.status === 'disabled')
                    notConfigured += 1;
                else failed += 1;
            } else {
                applyIntelPatch(node.id, intelFromAvailabilityResult(result));
                const outcome = result.result?.outcome || result.outcome;
                const latencyMs = result.result?.latencyMs ?? result.latencyMs;
                if (outcome === 'reachable' || outcome === 'available') {
                    ok += 1;
                    if (typeof latencyMs === 'number') {
                        pingResults.value = {
                            ...pingResults.value,
                            [node.id]: { status: 'ok', latency: Math.round(latencyMs) },
                        };
                    }
                } else if (outcome === 'not-configured') notConfigured += 1;
                else {
                    failed += 1;
                    pingResults.value = {
                        ...pingResults.value,
                        [node.id]: { status: 'error', latency: -1 },
                    };
                }
            }
        });
        return { ok, notConfigured, failed };
    }

    /** 从后端节点清单回填手动节点 intel（页面打开/异步任务完成后）。失败静默。 */
    async function hydrateNodeIntel() {
        const result = await fetchInspectionNodes();
        if (!result.success || !Array.isArray(result.data)) return false;
        const bySourceId = new Map();
        for (const item of result.data) {
            if (item?.origin === 'manual' && item.sourceId && item.inspection) {
                bySourceId.set(item.sourceId, item.inspection);
            }
        }
        if (bySourceId.size === 0) return true;
        const next = { ...intelByNodeId.value };
        for (const node of manualNodes.value) {
            const inspection = bySourceId.get(node.id);
            if (!inspection) continue;
            let intel = next[node.id] || {};
            if (inspection.entry) {
                intel = mergeNodeIntel(intel, intelFromEntryResult(inspection.entry));
            }
            if (inspection.availability || inspection.exit) {
                const status = inspection.availability?.status;
                intel = mergeNodeIntel(
                    intel,
                    intelFromAvailabilityResult({
                        result: {
                            outcome:
                                status === 'available'
                                    ? 'available'
                                    : status === 'unavailable' || status === 'check-failed'
                                      ? 'failed'
                                      : status === 'unsupported'
                                        ? 'unsupported'
                                        : undefined,
                            latencyMs:
                                inspection.latencyMs ?? inspection.availability?.lastLatencyMs,
                            checkedAt:
                                inspection.availability?.lastCheckedAt || inspection.updatedAt,
                            exitIp: inspection.exit?.ip,
                            exitCountryCode: inspection.exit?.countryCode,
                        },
                        availability: inspection.availability,
                    })
                );
            }
            next[node.id] = intel;
            if (typeof inspection.latencyMs === 'number') {
                pingResults.value = {
                    ...pingResults.value,
                    [node.id]: { status: 'ok', latency: Math.round(inspection.latencyMs) },
                };
            }
        }
        intelByNodeId.value = next;
        return true;
    }

    async function cancelInspection() {
        // 分片模式：置标志，当前片跑完后停止发下一片（已完成片的结果保留）
        inspectionCancelRequested = true;
        const task = inspectionTask.value;
        if (task?.id) {
            const result = await cancelInspectionTask(task.id);
            if (result.success && result.data) inspectionTask.value = result.data;
        } else if (task) {
            inspectionTask.value = { ...task, cancelRequested: true };
        }
        showToast(t('nodeCard.checkCancelled'), 'info');
    }

    async function runBackendCheck(kind) {
        const nodes = enabledManualNodes.value;
        if (nodes.length === 0) {
            showToast(t('manualNodes.noNodesToDelete'), 'info');
            return null;
        }
        let type =
            kind === 'ip-quality' ? 'entry-ip' : kind === 'latency' ? 'latency' : 'lightweight';
        if (kind === 'availability') {
            const settingsResult = await fetchNodeInspectionSettings();
            if (settingsResult.success && realCheckerStatus(settingsResult.data) === 'configured') {
                type = 'real-proxy';
            }
        }
        inspectionBusy.value = kind;
        inspectionCancelRequested = false;
        if (kind === 'latency') {
            pingingNodes.value = new Set(nodes.map((n) => n.id));
        }
        const progress = {
            id: null,
            type,
            status: 'running',
            total: nodes.length,
            completed: 0,
            succeeded: 0,
            failed: 0,
            cancelRequested: false,
        };
        inspectionTask.value = { ...progress };
        const summary = { ok: 0, notConfigured: 0, failed: 0 };
        let lastError = '';
        try {
            // 顺序分片（不并行发片：服务端每片落盘整份检测状态，
            // 并行会互相覆盖；顺序也能保证进度/取消语义简单）
            for (const chunk of chunkCheckNodes(nodes, type)) {
                if (inspectionCancelRequested) break;
                const result = await runNodeCheck({
                    type,
                    nodes: chunk.map((node) => ({
                        url: node.url,
                        name: node.name || '',
                        origin: 'manual',
                        sourceId: node.id,
                        sourceName: node.name || '',
                    })),
                });
                if (!result.success || !Array.isArray(result.data?.results)) {
                    // 单片失败只记这片，继续下一片，不整批放弃
                    lastError = result.error || t('nodeCard.checkFailed');
                    summary.failed += chunk.length;
                    progress.failed += chunk.length;
                } else {
                    const chunkSummary = applyCheckResults(type, chunk, result.data.results);
                    summary.ok += chunkSummary.ok;
                    summary.notConfigured += chunkSummary.notConfigured;
                    summary.failed += chunkSummary.failed;
                    progress.succeeded += chunkSummary.ok + chunkSummary.notConfigured;
                    progress.failed += chunkSummary.failed;
                }
                progress.completed += chunk.length;
                inspectionTask.value = { ...progress };
                if (kind === 'latency') {
                    const remaining = new Set(pingingNodes.value);
                    for (const node of chunk) remaining.delete(node.id);
                    pingingNodes.value = remaining;
                }
            }
            progress.status = inspectionCancelRequested ? 'cancelled' : 'completed';
            progress.cancelRequested = inspectionCancelRequested;
            inspectionTask.value = { ...progress };
            if (inspectionCancelRequested) {
                // 取消提示已在 cancelInspection 发出
            } else if (summary.notConfigured > 0 && summary.ok === 0 && summary.failed === 0) {
                showToast(t('nodeCard.checkNotConfigured'), 'info');
            } else if (kind === 'latency' && summary.failed === 0) {
                showToast(t('manualNodes.pingCompleted', { count: nodes.length }), 'success');
            } else if (summary.ok === 0 && summary.failed > 0 && lastError) {
                showToast(lastError, 'error');
            } else {
                showToast(
                    t('nodeCard.checkDone', {
                        ok: summary.ok,
                        failed: summary.failed + summary.notConfigured,
                    }),
                    summary.failed ? 'info' : 'success'
                );
            }
            return summary;
        } finally {
            inspectionBusy.value = '';
            if (kind === 'latency') pingingNodes.value = new Set();
        }
    }

    function checkIpQuality() {
        return runBackendCheck('ip-quality');
    }

    function checkAvailability() {
        return runBackendCheck('availability');
    }

    // 全部检测延迟：走后端 latency 检测（入口 TCP/TLS 耗时），结果同步到
    // pingResults（卡片延迟/按延迟排序）与 node.intel。
    async function pingAllNodes() {
        const nodesToTest = enabledManualNodes.value;
        if (nodesToTest.length === 0) return;
        showToast(t('manualNodes.pingStarted', { count: nodesToTest.length }), 'info');
        await runBackendCheck('latency');
    }

    return {
        manualNodes, // Returns computed filtered list
        manualNodeGroups,
        groupedManualNodes,
        manualNodesCurrentPage,
        manualNodesTotalPages,
        paginatedManualNodes,
        enabledManualNodesCount: computed(() => enabledManualNodes.value.length),
        searchTerm,
        activeGroupFilter, // New
        changeManualNodesPage,
        addNode,
        updateNode,
        renameNode,
        batchRenameNodes,
        deleteNode,
        deleteAllNodes,
        addNodesFromBulk,
        autoSortNodes,
        sortNodesByLatency,
        deduplicateNodes,
        buildDedupPlan,
        applyDedupPlan,
        reorderManualNodes, // Added
        renameGroup,
        deleteGroup,
        reorderGroups, // New: 调整分组顺序
        setGroupFilter, // New
        batchUpdateGroup, // New
        batchDeleteNodes, // New
        manualNodesPerPage, // Added
        pingResults,
        pingingNodes,
        pingNodeId,
        pingAllNodes,
        checkIpQuality,
        checkAvailability,
        hydrateNodeIntel,
        inspectionTask,
        inspectionBusy,
        cancelInspection,
    };
}
