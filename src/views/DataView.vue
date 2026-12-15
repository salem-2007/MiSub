<script setup>
    import { computed, defineAsyncComponent, onMounted, ref } from 'vue';
    import GlassButton from '../components/glass/GlassButton.vue';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import WebdavBackupSettings from '../components/settings/sections/WebdavBackupSettings.vue';
    import MigrationModal from '../components/modals/MigrationModal.vue';
    import { useSettingsLogic } from '../composables/useSettingsLogic.js';
    import { useDataStore } from '../stores/useDataStore.js';
    import { useToastStore } from '../stores/toast.js';
    import { api } from '../lib/http.js';
    import { useI18n } from '../i18n/index.js';
    import { isManualNodeEntry } from '../composables/manual-nodes/filters.js';

    /**
     * 数据页：备份导出（范围可选）、导入先校验预览（计数/范围/Token 覆盖勾选，
     * 默认不覆盖，overwriteTokens:true 才覆盖）、WebDAV、恢复快照说明、
     * 日志、存储与迁移状态。
     */
    const { t } = useI18n();
    const { settings, loadSettings, exportBackup } = useSettingsLogic();
    const dataStore = useDataStore();
    const { showToast } = useToastStore();
    const showLog = ref(false);
    const showMigration = ref(false);
    const exportScope = ref('dataOnly');
    const importFile = ref(null);
    const importPreview = ref(null);
    const overwriteTokens = ref(false);
    const importing = ref(false);
    const LogModal = defineAsyncComponent(() => import('../components/modals/LogModal.vue'));

    onMounted(loadSettings);

    const storageLabel = computed(() =>
        (settings.value?.storageType || 'kv').toUpperCase()
    );
    const d1Bound = computed(() => settings.value?.capabilities?.available === true);
    const persistenceOn = computed(() => settings.value?.enableNodePersistence === true);

    function countBackup(data) {
        const root = data?.data && typeof data.data === 'object' ? { ...data, ...data.data } : data || {};
        const items = root.misubs || root.subscriptions || [];
        const list = Array.isArray(items) ? items : [];
        return {
            subs: list.filter((i) => !isManualNodeEntry(i)).length,
            nodes:
                list.filter((i) => isManualNodeEntry(i)).length +
                (Array.isArray(root.manualNodes) ? root.manualNodes.length : 0),
            profiles: Array.isArray(root.profiles) ? root.profiles.length : 0,
            scope: root.scope || data?.scope || 'dataOnly',
        };
    }

    async function onImportFile(event) {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        importPreview.value = null;
        overwriteTokens.value = false;
        try {
            const text = await file.text();
            const data = JSON.parse(text);
            if (!data || typeof data !== 'object') throw new Error('not an object');
            importPreview.value = { data, fileName: file.name, ...countBackup(data) };
        } catch (error) {
            showToast(t('shell.core.importInvalid', { message: error.message }), 'error');
        }
    }

    async function confirmImport() {
        if (!importPreview.value || importing.value) return;
        importing.value = true;
        try {
            const result = await api.post('/api/backup/restore', {
                payload: importPreview.value.data,
                scope: importPreview.value.scope,
                overwriteTokens: overwriteTokens.value === true,
            });
            if (!result?.success) throw new Error(result?.message || result?.error || 'failed');
            showToast(t('backup.restoreSuccess'), 'success');
            importPreview.value = null;
            await dataStore.fetchData(true);
            setTimeout(() => window.location.reload(), 800);
        } catch (error) {
            showToast(t('backup.importFailedWithMessage', { message: error.message }), 'error');
        } finally {
            importing.value = false;
        }
    }
</script>

<template>
    <div>
        <header class="data-head">
            <h1>{{ t('shell.dataTitle') }}</h1>
            <p>{{ t('shell.dataSubtitle') }}</p>
        </header>

        <section class="surface-card core-panel data-panel">
            <h2><GlassIcon name="database" :size="18" /> {{ t('shell.dataBackup') }}</h2>
            <p class="core-sub">{{ t('shell.core.importSnapshotHint') }}</p>
            <div class="data-row">
                <div>
                    <label class="field-label" for="data-export-scope">{{ t('shell.core.dataExportScope') }}</label>
                    <select id="data-export-scope" v-model="exportScope" class="field-select data-scope">
                        <option value="dataOnly">{{ t('shell.core.scopeDataOnly') }}</option>
                        <option value="dataAndSettings">{{ t('shell.core.scopeDataSettings') }}</option>
                    </select>
                </div>
                <GlassButton icon="download" @click="exportBackup(exportScope)">{{ t('actions.export') }}</GlassButton>
                <GlassButton icon="upload" @click="importFile?.click()">{{ t('actions.import') }}</GlassButton>
                <input ref="importFile" type="file" class="data-file" accept="application/json,.json" @change="onImportFile" />
                <GlassButton icon="fileText" @click="showLog = true">{{ t('shell.dataLogs') }}</GlassButton>
            </div>

            <div v-if="importPreview" class="data-preview" aria-live="polite">
                <h3>{{ t('shell.core.importPreview') }} · {{ importPreview.fileName }}</h3>
                <p>{{ t('shell.core.importCounts', { subs: importPreview.subs, nodes: importPreview.nodes, profiles: importPreview.profiles }) }}</p>
                <p>{{ t('shell.core.importScope', { scope: importPreview.scope === 'dataAndSettings' ? t('shell.core.scopeDataSettings') : t('shell.core.scopeDataOnly') }) }}</p>
                <label class="check-row">
                    <input v-model="overwriteTokens" type="checkbox" />
                    {{ t('shell.core.importOverwriteTokens') }}
                </label>
                <p class="field-hint">{{ t('shell.core.importTokenHint') }}</p>
                <div class="data-row">
                    <GlassButton @click="importPreview = null">{{ t('actions.cancel') }}</GlassButton>
                    <GlassButton variant="primary" :loading="importing" @click="confirmImport">
                        {{ t('shell.core.importConfirm') }}
                    </GlassButton>
                </div>
            </div>
        </section>

        <section class="surface-card core-panel data-panel">
            <h2><GlassIcon name="history" :size="18" /> {{ t('shell.core.snapshotsTitle') }}</h2>
            <p class="core-sub">{{ t('shell.core.snapshotsHint') }}</p>
        </section>

        <section class="data-panel-plain">
            <WebdavBackupSettings :settings="settings" />
        </section>

        <section class="surface-card core-panel data-panel">
            <h2><GlassIcon name="database" :size="18" /> {{ t('shell.core.storageTitle') }}</h2>
            <dl class="data-detail">
                <div><dt>{{ t('shell.core.storageType') }}</dt><dd>{{ storageLabel }}</dd></div>
                <div><dt>D1</dt><dd>{{ d1Bound ? t('shell.core.storageD1Bound') : t('shell.core.storageD1Missing') }}</dd></div>
                <div><dt>{{ t('shell.core.nodePersistence') }}</dt><dd>{{ persistenceOn ? t('shell.core.on') : t('shell.core.off') }}</dd></div>
            </dl>
            <GlassButton v-if="settings?.storageType !== 'd1'" @click="showMigration = true">
                {{ t('shell.core.migrate') }}
            </GlassButton>
        </section>

        <LogModal v-if="showLog" :show="showLog" @update:show="showLog = $event" />
        <MigrationModal v-model:show="showMigration" @success="loadSettings" />
    </div>
</template>

<style scoped>
    .data-head { margin-bottom: var(--head-gap); }
    .data-head h1 { font-size: var(--title-size); margin: 0; color: var(--text-1); }
    .data-head p { margin: 4px 0 0; color: var(--text-3); font-size: var(--subtitle-size); }
    .data-panel { margin-bottom: var(--gap-grid); }
    .data-panel-plain { min-width: 0; margin-bottom: var(--gap-grid); }
    .data-row { display: flex; gap: var(--gap-actions); flex-wrap: wrap; align-items: flex-end; }
    .data-scope { width: auto; }
    .data-file { display: none; }
    .data-preview {
        margin-top: var(--gap-stack); padding: var(--card-pad-sm); border: 1px solid var(--border-standard);
        border-radius: var(--inner-radius); background: var(--surface-2);
    }
    .data-preview h3 { font-size: var(--body-size); margin: 0 0 8px; color: var(--text-1); overflow-wrap: anywhere; }
    .data-preview p { font-size: var(--caption-size); color: var(--text-2); margin: 4px 0; }
    .data-detail { display: flex; flex-direction: column; gap: 10px; margin: 0 0 var(--gap-grid); }
    .data-detail > div { display: flex; justify-content: space-between; gap: var(--gap-stack); font-size: var(--caption-size); }
    .data-detail dt { color: var(--text-3); }
    .data-detail dd { margin: 0; color: var(--text-1); font-weight: 650; }
</style>
