<script setup>
    import { computed, ref, watch } from 'vue';
    import { useRouter } from 'vue-router';
    import GlassSheet from '../glass/GlassSheet.vue';
    import GlassButton from '../glass/GlassButton.vue';
    import GlassIcon from '../glass/GlassIcon.vue';
    import { useDataStore } from '../../stores/useDataStore.js';
    import { useToastStore } from '../../stores/toast.js';
    import { useI18n } from '../../i18n/index.js';
    import { parseImportText, needsServerParsing } from '../../utils/source-import.js';
    import { generateNodeId, generateSubscriptionId } from '../../utils/id.js';
    import { fetchNodeCount } from '../../lib/api.js';
    import { api } from '../../lib/http.js';
    import { formatBytes } from '../../shared/utils.js';

    /**
     * 统一添加流程：概览 / 订阅源 / 命令面板共用同一个抽屉。
     * 粘贴即识别（订阅 / 节点 / 无效分组预览、逐项勾选、重复标记），
     * 确认后写入并保存，随后自动拉取订阅并逐项汇报节点数/流量/到期；
     * 拉取失败说明原因与下一步（重试 / 检查链接 / 内网白名单设置）。
     */
    const props = defineProps({
        show: { type: Boolean, default: false },
    });
    const emit = defineEmits(['update:show', 'done']);
    const { t, locale } = useI18n();
    const router = useRouter();
    const dataStore = useDataStore();
    const { showToast } = useToastStore();

    const text = ref('');
    const items = ref([]);
    const selected = ref(new Set());
    const parsing = ref(false);
    const parseError = ref('');
    const phase = ref('edit'); // edit | working | result
    const results = ref([]);
    const showAdvanced = ref(false);
    const group = ref('');
    const notes = ref('');
    const customUserAgent = ref('');
    const exclude = ref('');
    const fetchProxy = ref('');
    const enableAfterAdd = ref(true);
    const fileInput = ref(null);
    let parseSeq = 0;

    const counts = computed(() => ({
        subscription: items.value.filter((i) => i.kind === 'subscription').length,
        node: items.value.filter((i) => i.kind === 'node').length,
        invalid: items.value.filter((i) => i.kind === 'invalid').length,
    }));
    const selectedItems = computed(() =>
        items.value.filter((i) => i.kind !== 'invalid' && selected.value.has(i.key))
    );
    const grouped = computed(() => [
        { kind: 'subscription', label: t('shell.core.kindSubscription'), list: items.value.filter((i) => i.kind === 'subscription') },
        { kind: 'node', label: t('shell.core.kindNode'), list: items.value.filter((i) => i.kind === 'node') },
        { kind: 'invalid', label: t('shell.core.kindInvalid'), list: items.value.filter((i) => i.kind === 'invalid') },
    ]);

    function reset() {
        text.value = '';
        items.value = [];
        selected.value = new Set();
        parseError.value = '';
        phase.value = 'edit';
        results.value = [];
        showAdvanced.value = false;
        group.value = '';
        notes.value = '';
        customUserAgent.value = '';
        exclude.value = '';
        fetchProxy.value = '';
        enableAfterAdd.value = true;
    }

    watch(
        () => props.show,
        (open) => {
            if (open) reset();
        }
    );

    async function recognize(raw) {
        const seq = ++parseSeq;
        parseError.value = '';
        let effective = raw;
        if (needsServerParsing(raw)) {
            parsing.value = true;
            try {
                const parsed = await api.post('/api/parse_subscription', { content: raw });
                const converted = (parsed?.data?.nodes || [])
                    .map((node) => node?.url)
                    .filter(Boolean);
                if (!parsed?.success || converted.length === 0) throw new Error('empty');
                const kept = raw
                    .split('\n')
                    .map((line) => line.trim())
                    .filter((line) => /^https?:\/\//i.test(line));
                effective = [...converted, ...kept].join('\n');
            } catch {
                if (seq === parseSeq) parseError.value = t('shell.core.parseServerFailed');
            } finally {
                if (seq === parseSeq) parsing.value = false;
            }
        }
        if (seq !== parseSeq) return;
        const existingUrls = (dataStore.subscriptions || []).map((s) => s.url).filter(Boolean);
        items.value = parseImportText(effective, { existingUrls });
        selected.value = new Set(
            items.value.filter((i) => i.kind !== 'invalid' && !i.duplicate).map((i) => i.key)
        );
    }

    let debounce = null;
    watch(text, (value) => {
        clearTimeout(debounce);
        if (!value.trim()) {
            items.value = [];
            selected.value = new Set();
            parseError.value = '';
            return;
        }
        debounce = setTimeout(() => recognize(value), 250);
    });

    function toggleItem(item) {
        if (item.kind === 'invalid') return;
        const next = new Set(selected.value);
        if (next.has(item.key)) next.delete(item.key);
        else next.add(item.key);
        selected.value = next;
    }

    async function onFile(event) {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        text.value = await file.text();
    }

    function buildEntry(item) {
        const base = {
            createdAt: new Date().toISOString(),
            name: item.name?.trim() || item.host || item.protocol,
            url: item.url,
            enabled: enableAfterAdd.value,
            notes: notes.value.trim(),
            exclude: exclude.value.trim(),
            customUserAgent: customUserAgent.value.trim(),
            fetchProxy: fetchProxy.value.trim(),
        };
        if (item.kind === 'subscription') {
            return { ...base, id: generateSubscriptionId(), autoUpdate: true, website: '' };
        }
        return {
            ...base,
            id: generateNodeId(),
            isManualNode: true,
            status: 'unchecked',
            group: group.value.trim() || null,
            colorTag: null,
        };
    }

    async function fetchOne(result) {
        result.state = 'fetching';
        result.error = '';
        const entry = (dataStore.subscriptions || []).find((s) => s.id === result.id);
        const res = await fetchNodeCount(
            result.url,
            entry?.fetchProxy || '',
            Boolean(entry?.plusAsSpace),
            entry?.customUserAgent || ''
        );
        if (res.success) {
            const data = res.data?.data || res.data || {};
            result.state = 'ok';
            result.nodeCount = data.count || 0;
            result.userInfo = data.userInfo || null;
            if (entry) {
                entry.nodeCount = result.nodeCount;
                entry.userInfo = result.userInfo;
                entry.lastError = null;
                entry.lastUpdate = new Date().toISOString();
            }
        } else {
            result.state = 'error';
            result.error = res.error || '';
            if (entry) entry.lastError = result.error;
        }
    }

    async function confirmAdd() {
        const chosen = selectedItems.value;
        if (chosen.length === 0 || phase.value === 'working') return;
        phase.value = 'working';
        const entries = chosen.map((item) => ({ item, entry: buildEntry(item) }));
        // 逆序 unshift 保持粘贴顺序
        for (let i = entries.length - 1; i >= 0; i--) {
            dataStore.addSubscription(entries[i].entry);
        }
        dataStore.markDirty();
        const saved = await dataStore.saveData();
        if (!saved) {
            phase.value = 'edit';
            showToast(t('shell.core.saveFailedNext'), 'error');
            return;
        }
        results.value = entries.map(({ item, entry }) => ({
            id: entry.id,
            kind: item.kind,
            name: entry.name,
            url: entry.url,
            privateHost: item.privateHost,
            state: item.kind === 'node' ? 'ok' : 'fetching',
            nodeCount: item.kind === 'node' ? 1 : null,
            userInfo: null,
            error: '',
        }));
        phase.value = 'result';
        emit('done', results.value);
        const subs = results.value.filter((r) => r.kind === 'subscription');
        await Promise.allSettled(subs.map((r) => fetchOne(r)));
        if (subs.length > 0) {
            dataStore.markDirty();
            await dataStore.saveData();
        }
    }

    async function retry(result) {
        await fetchOne(result);
        dataStore.markDirty();
        await dataStore.saveData();
    }

    function trafficLine(result) {
        const info = result.userInfo;
        if (!info || !Number(info.total)) return '';
        const used = Number(info.upload || 0) + Number(info.download || 0);
        const expire = Number(info.expire || 0);
        const date = expire
            ? new Date(expire * 1000).toLocaleDateString(locale.value === 'en-US' ? 'en-US' : 'zh-CN')
            : t('shell.core.noExpire');
        return t('shell.core.trafficExpire', {
            used: formatBytes(used),
            total: formatBytes(Number(info.total)),
            date,
        });
    }

    function close() {
        emit('update:show', false);
    }
    function goPrivateSetting() {
        close();
        router.push('/settings/security?focus=private-urls').catch(() => {});
    }
    function goSources() {
        close();
        router.push('/sources?tab=subscriptions').catch(() => {});
    }
</script>

<template>
    <GlassSheet :show="show" :title="t('shell.core.addSource')" @update:show="emit('update:show', $event)">
        <template v-if="phase !== 'result'">
            <label class="field-label" for="add-source-text">{{ t('shell.core.pasteLabel') }}</label>
            <textarea
                id="add-source-text"
                v-model="text"
                class="field-textarea add-textarea"
                rows="5"
                :placeholder="t('shell.core.pastePlaceholder')"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
            ></textarea>
            <p class="field-hint">{{ t('shell.core.pasteHint') }}</p>
            <div class="add-row">
                <GlassButton icon="upload" @click="fileInput?.click()">
                    {{ t('shell.core.chooseFile') }}
                </GlassButton>
                <input ref="fileInput" type="file" class="add-file" accept=".txt,.json,.yaml,.yml,.conf,text/plain,application/json" @change="onFile" />
                <span v-if="parsing" class="tag-chip" role="status">{{ t('shell.core.parsingServer') }}</span>
            </div>
            <p v-if="parseError" class="field-error" role="alert">{{ parseError }}</p>

            <section class="add-preview" aria-live="polite">
                <div class="add-preview-head">
                    <strong>{{ t('shell.core.recognized') }}</strong>
                    <span class="tag-chip tag-chip--accent">{{ t('shell.core.kindSubscription') }} {{ counts.subscription }}</span>
                    <span class="tag-chip">{{ t('shell.core.kindNode') }} {{ counts.node }}</span>
                    <span v-if="counts.invalid" class="tag-chip tag-chip--danger">{{ t('shell.core.kindInvalid') }} {{ counts.invalid }}</span>
                </div>
                <p v-if="items.length === 0" class="field-hint">{{ t('shell.core.previewEmpty') }}</p>
                <div v-for="groupBlock in grouped" :key="groupBlock.kind">
                    <ul v-if="groupBlock.list.length" class="add-list">
                        <li v-for="item in groupBlock.list" :key="item.key" class="add-item" :class="{ 'add-item--invalid': item.kind === 'invalid' }">
                            <label class="check-row add-check">
                                <input
                                    type="checkbox"
                                    :checked="selected.has(item.key)"
                                    :disabled="item.kind === 'invalid'"
                                    :aria-label="item.name"
                                    @change="toggleItem(item)"
                                />
                            </label>
                            <div class="add-item-main">
                                <input
                                    v-if="item.kind !== 'invalid'"
                                    v-model="item.name"
                                    class="field-input add-name"
                                    :aria-label="t('shell.core.nameLabel')"
                                />
                                <span v-else class="add-invalid-text">{{ item.url }}</span>
                                <span class="add-item-meta">
                                    {{ groupBlock.label }}
                                    <template v-if="item.protocol"> · {{ item.protocol }}</template>
                                    <template v-if="item.host"> · {{ item.host }}</template>
                                </span>
                                <span v-if="item.duplicate" class="add-item-warn">
                                    {{ t('shell.core.duplicate') }} · {{ t('shell.core.duplicateHint') }}
                                </span>
                                <span v-if="item.kind === 'invalid'" class="add-item-warn">{{ t('shell.core.invalidHint') }}</span>
                            </div>
                        </li>
                    </ul>
                </div>
            </section>

            <button type="button" class="add-advanced-toggle" :aria-expanded="showAdvanced" @click="showAdvanced = !showAdvanced">
                {{ t('shell.core.advanced') }}
                <GlassIcon name="chevronDown" :size="16" />
            </button>
            <div v-if="showAdvanced" class="add-advanced">
                <div>
                    <label class="field-label" for="add-group">{{ t('shell.core.groupLabel') }}</label>
                    <input id="add-group" v-model="group" class="field-input" />
                </div>
                <div>
                    <label class="field-label" for="add-notes">{{ t('shell.core.notesLabel') }}</label>
                    <input id="add-notes" v-model="notes" class="field-input" />
                </div>
                <div>
                    <label class="field-label" for="add-ua">{{ t('shell.core.userAgentLabel') }}</label>
                    <input id="add-ua" v-model="customUserAgent" class="field-input" autocomplete="off" />
                </div>
                <div>
                    <label class="field-label" for="add-exclude">{{ t('shell.core.excludeLabel') }}</label>
                    <input id="add-exclude" v-model="exclude" class="field-input" />
                </div>
                <div>
                    <label class="field-label" for="add-proxy">{{ t('shell.core.fetchProxyLabel') }}</label>
                    <input id="add-proxy" v-model="fetchProxy" class="field-input" autocomplete="off" />
                </div>
                <label class="check-row">
                    <input v-model="enableAfterAdd" type="checkbox" />
                    {{ t('shell.core.enableAfterAdd') }}
                </label>
            </div>
        </template>

        <template v-else>
            <p class="add-done"><GlassIcon name="check" :size="18" /> {{ t('shell.core.addDone') }}</p>
            <ul class="add-list">
                <li v-for="result in results" :key="result.id" class="add-result">
                    <div class="add-item-main">
                        <strong>{{ result.name }}</strong>
                        <span v-if="result.state === 'fetching'" class="add-item-meta" role="status">{{ t('shell.core.adding') }}</span>
                        <span v-else-if="result.state === 'ok'" class="add-item-meta">
                            {{ result.kind === 'node' ? t('shell.core.nodeAdded') : t('shell.core.fetchOk', { count: result.nodeCount }) }}
                            <template v-if="trafficLine(result)"> · {{ trafficLine(result) }}</template>
                        </span>
                        <template v-else>
                            <span class="add-item-warn">{{ t('shell.core.fetchFailed') }}<template v-if="result.error">：{{ result.error }}</template></span>
                            <span class="add-item-meta">{{ t('shell.core.fetchFailedNext') }}</span>
                            <span v-if="result.privateHost" class="add-item-warn">{{ t('shell.core.privateHint') }}</span>
                        </template>
                    </div>
                    <div v-if="result.state === 'error'" class="add-result-actions">
                        <GlassButton icon="refresh" @click="retry(result)">{{ t('shell.core.retry') }}</GlassButton>
                        <GlassButton v-if="result.privateHost" icon="shield" @click="goPrivateSetting">
                            {{ t('shell.core.openPrivateSetting') }}
                        </GlassButton>
                    </div>
                </li>
            </ul>
        </template>

        <template #footer>
            <template v-if="phase !== 'result'">
                <span class="add-selected">{{ t('shell.core.selectedCount', { count: selectedItems.length }) }}</span>
                <GlassButton @click="close">{{ t('actions.cancel') }}</GlassButton>
                <GlassButton
                    variant="primary"
                    icon="plus"
                    :loading="phase === 'working'"
                    :disabled="selectedItems.length === 0 || parsing"
                    @click="confirmAdd"
                >
                    {{ t('shell.core.confirmAdd', { count: selectedItems.length }) }}
                </GlassButton>
            </template>
            <template v-else>
                <GlassButton @click="goSources">{{ t('shell.core.viewSources') }}</GlassButton>
                <GlassButton variant="primary" @click="close">{{ t('shell.core.done') }}</GlassButton>
            </template>
        </template>
    </GlassSheet>
</template>

<style scoped>
    .add-textarea { font-family: var(--font-mono); font-size: 13px; }
    .add-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 10px; }
    .add-file { display: none; }
    .add-preview { margin-top: var(--gap-stack); }
    .add-preview-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; color: var(--text-1); font-size: 14px; }
    .add-list { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .add-item, .add-result {
        display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px;
        border: 1px solid var(--border-subtle); border-radius: var(--inner-radius);
        background: var(--surface-1); min-width: 0;
    }
    .add-item--invalid { background: var(--danger-soft); }
    .add-check { min-height: var(--control-h); padding-top: 2px; }
    .add-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; color: var(--text-1); font-size: 14px; }
    .add-name { min-height: var(--field-h); padding: 10px 12px; }
    .add-invalid-text { font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }
    .add-item-meta { font-size: 12px; color: var(--text-3); overflow-wrap: anywhere; }
    .add-item-warn { font-size: 12px; color: var(--danger); line-height: 1.5; overflow-wrap: anywhere; }
    .add-advanced-toggle {
        display: inline-flex; align-items: center; gap: 6px; min-height: var(--control-h); margin-top: 8px;
        padding: 8px 4px; border: 0; background: transparent; color: var(--accent);
        font-size: 14px; font-weight: 650; cursor: pointer;
    }
    .add-advanced { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap-grid); padding: 6px 0 4px; }
    @media (min-width: 640px) { .add-advanced { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .add-selected { margin-right: auto; font-size: 13px; color: var(--text-3); align-self: center; }
    .add-done { display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--success); margin: 4px 0 14px; }
    .add-result-actions { display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; }
    @media (max-width: 520px) {
        .add-result { flex-direction: column; }
        .add-result-actions { flex-direction: row; flex-wrap: wrap; }
    }
</style>
