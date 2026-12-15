<script setup>
    import { computed, nextTick, onMounted, ref, watch } from 'vue';
    import { RouterLink, useRoute } from 'vue-router';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassButton from '../components/glass/GlassButton.vue';
    import MigrationModal from '../components/modals/MigrationModal.vue';
    import BasicSettings from '../components/settings/sections/BasicSettings.vue';
    import HomeSettings from '../components/settings/sections/HomeSettings.vue';
    import CustomPageSettings from '../components/settings/sections/CustomPageSettings.vue';
    import GlobalSettings from '../components/settings/sections/GlobalSettings.vue';
    import ClientSettings from '../components/settings/sections/ClientSettings.vue';
    import SystemSettings from '../components/settings/sections/SystemSettings.vue';
    import TransformCard from '../components/settings/sections/ServiceSettings/TransformCard.vue';
    import DnsOverrideCard from '../components/settings/sections/ServiceSettings/DnsOverrideCard.vue';
    import ClashEnhanceCard from '../components/settings/sections/ServiceSettings/ClashEnhanceCard.vue';
    import TelegramCard from '../components/settings/sections/ServiceSettings/TelegramCard.vue';
    import CronCard from '../components/settings/sections/ServiceSettings/CronCard.vue';
    import SecuritySettings from '../components/settings/sections/SecuritySettings.vue';
    import AiSettings from '../components/settings/sections/AiSettings.vue';
    import NodeInspectionSettings from '../components/settings/sections/NodeInspectionSettings.vue';
    import { useSettingsLogic } from '../composables/useSettingsLogic.js';
    import { useThemeStore, BACKGROUND_PRESETS } from '../stores/theme.js';
    import { SETTINGS_SECTIONS } from '../router/navigation.js';
    import { useI18n } from '../i18n/index.js';
    import { resolveSettingsFocusAnchor } from '../utils/dashboard-deeplink.js';
    import { searchSettings } from '../utils/settings-search.js';
    import { useRouter } from 'vue-router';

    /**
     * 设置子路由 /settings/:section（basic/security/transform/notify/cron/public/ai/advanced）。
     * 保存语义统一：脏标记 + 浮动玻璃保存条（未保存/保存/放弃）；
     * 改密、注销所有设备、TG webhook 等即时操作在区块内标注立即生效。
     * TG 运维并入 notify 的 TG 区块；AI 为独立子页。
     */
    const { t } = useI18n();
    const route = useRoute();
    const router = useRouter();
    const settingsQuery = ref('');
    const settingsResults = computed(() => searchSettings(settingsQuery.value, t));
    function goSettingsResult(item) { settingsQuery.value=''; router.push(`/settings/${item.section}`); }
    const themeStore = useThemeStore();

    const {
        settings,
        disguiseConfig,
        isLoading,
        isSaving,
        showMigrationModal,
        restartCountdown,
        hasWhitespace,
        isStorageTypeValid,
        loadSettings,
        handleSave,
        handleMigrationSuccess,
        handleReset,
    } = useSettingsLogic();

    const section = computed(() => {
        const raw = route.params?.section;
        if (raw === 'cron') return 'notify'; // 旧深链接兼容
        return SETTINGS_SECTIONS.some((s) => s.id === raw) ? raw : 'basic';
    });
    const highlightedFocusId = ref('');
    const snapshot = ref('');
    const settingsDirty = computed(
        () =>
            Boolean(snapshot.value) &&
            snapshot.value !== JSON.stringify({ settings: settings.value, disguise: disguiseConfig.value })
    );
    function takeSnapshot() {
        snapshot.value = JSON.stringify({ settings: settings.value, disguise: disguiseConfig.value });
    }
    function discardChanges() {
        if (!snapshot.value) return;
        const parsed = JSON.parse(snapshot.value);
        settings.value = parsed.settings;
        disguiseConfig.value = parsed.disguise;
        if (settings.value?.backgroundPreset) {
            themeStore.applyBackgroundPreset(settings.value.backgroundPreset);
        }
        themeStore.applyBackgroundAnimation(settings.value?.backgroundAnimation !== false);
    }
    async function saveAndSnapshot() {
        const ok = await handleSave();
        if (ok) takeSnapshot();
    }
    let highlightTimer = null;

    function applyFocusFromQuery() {
        const focus = route.query?.focus;
        const anchorId =
            focus === 'tokens'
                ? 'setting-tokens'
                : focus === 'private-urls'
                  ? 'setting-private-urls'
                  : resolveSettingsFocusAnchor(focus);
        if (!anchorId) return;
        highlightedFocusId.value = anchorId;
        clearTimeout(highlightTimer);
        highlightTimer = setTimeout(() => {
            highlightedFocusId.value = '';
        }, 2400);
        nextTick(() => {
            document.getElementById(anchorId)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        });
    }

    const backgroundPreset = computed({
        get: () => settings.value?.backgroundPreset || 'mist',
        set: (preset) => {
            if (settings.value) settings.value.backgroundPreset = preset;
            themeStore.applyBackgroundPreset(preset);
        },
    });

    const backgroundAnimation = computed({
        get: () => settings.value?.backgroundAnimation !== false,
        set: (enabled) => {
            if (settings.value) settings.value.backgroundAnimation = enabled;
            themeStore.applyBackgroundAnimation(enabled);
        },
    });

    function reloadNow() {
        window.location.reload();
    }
    onMounted(async () => {
        await loadSettings();
        takeSnapshot();
        applyFocusFromQuery();
    });
    watch(() => route.query.focus, applyFocusFromQuery);
    watch(section, () => nextTick(applyFocusFromQuery));
</script>

<template>
    <div>
        <header class="settings-head">
            <h1>{{ t('settings.title') }}</h1>
            <p>{{ t('shell.settingsSubtitle') }}</p>
            <div class="settings-search">
                <input v-model="settingsQuery" type="search" class="field-input" :placeholder="t('shell.settingsSearchPlaceholder')" :aria-label="t('shell.settingsSearchPlaceholder')" />
                <div v-if="settingsQuery" class="glass-regular settings-search-results" role="listbox">
                    <button v-for="item in settingsResults" :key="item.labelKey" type="button" class="settings-search-item" @click="goSettingsResult(item)">
                        <span>{{ t(item.labelKey) }}</span>
                        <small>{{ t(`shell.settingsSections.${item.section}`) }}</small>
                    </button>
                    <p v-if="!settingsResults.length" class="field-hint">{{ t('shell.settingsSearchEmpty') }}</p>
                </div>
            </div>
        </header>

        <div class="settings-layout">
            <nav class="glass-thin settings-nav" :aria-label="t('settings.title')">
                <RouterLink
                    v-for="item in SETTINGS_SECTIONS"
                    :key="item.id"
                    :to="`/settings/${item.id}`"
                    class="settings-nav-item"
                    :class="{ 'settings-nav-item--active': section === item.id }"
                >
                    <GlassIcon :name="item.icon" :size="18" />
                    <span>{{ t(item.labelKey) }}</span>
                </RouterLink>
            </nav>

            <div class="settings-body">
                <div v-if="isLoading" class="surface-card settings-loading" role="status">
                    {{ t('settings.loading') }}
                </div>

                <template v-else>
                    <div
                        v-if="restartCountdown !== null"
                        class="settings-restart"
                        role="status"
                        aria-live="polite"
                    >
                        <span>{{ t('settings.reloadCountdown', { seconds: restartCountdown }) }}</span>
                        <button type="button" @click="reloadNow">
                            {{ t('settings.reloadNow') }}
                        </button>
                    </div>

                    <template v-if="section === 'basic'">
                        <section class="surface-card settings-bg-card">
                            <h2>{{ t('shell.background') }}</h2>
                            <div class="settings-bg-options" role="radiogroup" :aria-label="t('shell.background')">
                                <button
                                    v-for="preset in BACKGROUND_PRESETS"
                                    :key="preset"
                                    type="button"
                                    role="radio"
                                    :aria-checked="backgroundPreset === preset"
                                    class="settings-bg-option"
                                    :class="{ 'settings-bg-option--active': backgroundPreset === preset }"
                                    @click="backgroundPreset = preset"
                                >
                                    <span class="settings-bg-swatch" :data-preset="preset"></span>
                                    {{ t(`shell.background${preset[0].toUpperCase()}${preset.slice(1)}`) }}
                                </button>
                            </div>
                            <label class="settings-bg-anim">
                                <input v-model="backgroundAnimation" type="checkbox" />
                                <span>
                                    {{ t('shell.backgroundAnimation') }}
                                    <small>{{ t('shell.backgroundAnimationHint') }}</small>
                                </span>
                            </label>
                        </section>
                        <BasicSettings
                            :settings="settings"
                            :disguise-config="disguiseConfig"
                            :highlighted-focus-id="highlightedFocusId"
                        />
                    </template>

                    <SecuritySettings v-else-if="section === 'security'" :settings="settings" />

                    <div v-else-if="section === 'transform'" class="settings-stack">
                        <GlobalSettings :settings="settings" />
                        <TransformCard :settings="settings" />
                        <DnsOverrideCard :settings="settings" />
                        <ClashEnhanceCard :settings="settings" />
                    </div>

                    <div v-else-if="section === 'notify'" class="settings-stack">
                        <TelegramCard :settings="settings" />
                        <section class="surface-card core-panel">
                            <h2>{{ t('shell.notifyThresholdTitle') }}</h2>
                            <p class="core-sub">{{ t('shell.notifyThresholdDesc') }}</p>
                            <div class="settings-thresholds">
                                <label class="field-label">{{ t('shell.notifyThresholdDays') }}
                                    <input v-model.number="settings.NotifyThresholdDays" type="number" min="0" max="90" class="field-input" />
                                </label>
                                <label class="field-label">{{ t('shell.notifyThresholdPercent') }}
                                    <input v-model.number="settings.NotifyThresholdPercent" type="number" min="1" max="100" class="field-input" />
                                </label>
                            </div>
                        </section>
                        <CronCard :settings="settings" />
                    </div>

                    <NodeInspectionSettings
                        v-else-if="section === 'inspection'"
                        :settings="settings"
                    />

                    <AiSettings v-else-if="section === 'ai'" :settings="settings" />

                    <div v-else-if="section === 'public'" class="settings-stack">
                        <section class="surface-card core-panel">
                            <label class="check-row">
                                <input v-model="settings.enablePublicPage" type="checkbox" />
                                {{ t('settings.publicPageAccessTitle') }}
                            </label>
                            <p class="field-hint">{{ t('settings.publicPageAccessDesc') }}</p>
                            <RouterLink to="/explore">
                                <GlassButton icon="globe">{{ t('shell.openPublicPage') }}</GlassButton>
                            </RouterLink>
                        </section>
                        <HomeSettings :settings="settings" />
                        <CustomPageSettings :settings="settings" />
                        <ClientSettings />
                    </div>

                    <div v-else class="settings-stack">
                        <SystemSettings :settings="settings" @migrate="showMigrationModal = true" />
                        <section class="surface-card core-panel">
                            <h2>{{ t('shell.settingsDataLinkTitle') }}</h2>
                            <p class="core-sub">{{ t('shell.settingsDataLinkDesc') }}</p>
                            <RouterLink to="/data"><GlassButton>{{ t('shell.settingsDataLinkAction') }}</GlassButton></RouterLink>
                        </section>
                        <section class="surface-card core-panel settings-danger">
                            <h2><GlassIcon name="alert" :size="18" /> {{ t('shell.core.dangerTitle') }}</h2>
                            <p class="core-sub">{{ t('shell.core.dangerHint') }}</p>
                            <GlassButton variant="danger" icon="trash" @click="handleReset">
                                {{ t('shell.core.resetFactory') }}
                            </GlassButton>
                        </section>
                    </div>
                </template>

                <p class="field-hint">{{ t('shell.core.instantNote') }}</p>
                <div v-if="settingsDirty" class="glass-regular settings-savebar" role="status">
                    <span>{{ t('shell.core.unsaved') }}</span>
                    <GlassButton @click="discardChanges">{{ t('shell.core.discardChanges') }}</GlassButton>
                    <GlassButton
                        variant="primary"
                        :loading="isSaving"
                        :disabled="hasWhitespace || !isStorageTypeValid"
                        @click="saveAndSnapshot"
                    >
                        {{ isSaving ? t('settings.saving') : t('shell.core.saveChanges') }}
                    </GlassButton>
                </div>
            </div>
        </div>

        <MigrationModal
            v-model:show="showMigrationModal"
            @success="handleMigrationSuccess"
        />
    </div>
</template>

<style scoped>
    .settings-head {
        margin-bottom: var(--head-gap);
    }
    .settings-head p {
        margin: 4px 0 0;
        color: var(--text-3);
        font-size: var(--subtitle-size);
    }
    .settings-head h1 {
        font-size: var(--title-size);
        margin: 0;
        color: var(--text-1);
    }
    .settings-layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gap-stack);
        align-items: start;
    }
    .settings-nav {
        display: flex;
        gap: 4px;
        padding: 4px;
        border-radius: var(--radius-pill);
        overflow-x: auto;
        scrollbar-width: none;
    }
    .settings-nav::-webkit-scrollbar {
        display: none;
    }
    .settings-nav-item {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-height: var(--control-h);
        padding: 9px 16px;
        border-radius: var(--radius-pill);
        color: var(--text-2);
        font-size: var(--body-size);
        font-weight: 600;
        text-decoration: none;
        white-space: nowrap;
        transition: background-color var(--duration-fast) var(--ease-out),
            color var(--duration-fast) var(--ease-out);
    }
    .settings-nav-item:hover {
        color: var(--text-1);
        background: var(--surface-hover);
    }
    .settings-nav-item--active {
        background: var(--btn-primary-bg);
        color: var(--btn-primary-text);
    }
    .settings-body {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: var(--gap-stack);
    }
    .settings-stack {
        display: flex;
        flex-direction: column;
        gap: var(--gap-section);
        min-width: 0;
    }
    .settings-loading {
        padding: var(--gap-public-section);
        text-align: center;
        color: var(--text-3);
        border-radius: var(--card-radius);
    }
    .settings-restart {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 12px var(--card-pad-sm);
        border-radius: var(--inner-radius);
        background: var(--warning-soft);
        color: var(--warning);
        font-size: var(--body-size);
    }
    .settings-restart button {
        border: 0;
        background: transparent;
        color: inherit;
        font-weight: 650;
        min-height: var(--control-h);
        padding: 8px 10px;
        cursor: pointer;
    }
    .settings-bg-card {
        padding: var(--card-pad);
        border-radius: var(--card-radius);
    }
    .settings-bg-card h2 {
        font-size: var(--section-title-size);
        margin: 0 0 var(--gap-grid);
        color: var(--text-1);
    }
    .settings-bg-options {
        display: flex;
        gap: var(--gap-actions);
        flex-wrap: wrap;
    }
    .settings-bg-option {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-height: var(--control-h);
        padding: 8px 14px;
        border: 1px solid var(--border-standard);
        border-radius: var(--radius-pill);
        background: var(--surface-1);
        color: var(--text-2);
        font-size: var(--caption-size);
        font-weight: 600;
        cursor: pointer;
    }
    .settings-bg-option--active {
        border-color: var(--text-1);
        color: var(--text-1);
        background: var(--surface-hover);
    }
    .settings-bg-swatch {
        width: 18px;
        height: 18px;
        border-radius: 50%;
        border: 1px solid var(--border-standard);
        background: linear-gradient(135deg, #dfe4ea, #f4f4f6);
    }
    .settings-bg-anim {
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: var(--control-h);
        margin-top: 10px;
        color: var(--text-1);
        font-size: var(--caption-size);
        font-weight: 600;
        cursor: pointer;
    }
    .settings-bg-anim input { width: 18px; height: 18px; accent-color: var(--text-1); }
    .settings-bg-anim small { display: block; color: var(--text-3); font-weight: 400; margin-top: 2px; }
    .settings-bg-swatch[data-preset='stone'] {
        background: linear-gradient(135deg, #ddd4c4, #f5f4f1);
    }
    .settings-bg-swatch[data-preset='slate'] {
        background: linear-gradient(135deg, #9fb2c4, #e8edf2);
    }
    .settings-bg-swatch[data-preset='plain'] {
        background: var(--surface-2);
    }
    .settings-search { position: relative; max-width: 520px; margin-top: var(--gap-grid); }
    .settings-search-results { position: absolute; z-index: 30; left: 0; right: 0; top: calc(100% + 6px); padding: 6px; border-radius: var(--inner-radius); display: flex; flex-direction: column; }
    .settings-search-item { display: flex; justify-content: space-between; gap: 12px; min-height: var(--control-h); align-items: center; padding: 8px 12px; border: 0; border-radius: var(--radius-pill); background: transparent; color: var(--text-1); cursor: pointer; text-align: left; }
    .settings-search-item:hover { background: var(--surface-hover); }
    .settings-search-item small { color: var(--text-3); }
    .settings-thresholds { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: var(--gap-grid); }
    .settings-danger { border-color: var(--danger); }
    .settings-danger h2 { color: var(--danger); }
    .settings-savebar {
        position: sticky;
        bottom: calc(var(--mobile-nav-height) + var(--chrome-offset));
        z-index: 20;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gap-grid);
        padding: 10px 12px 10px 20px;
        border-radius: var(--radius-pill);
        font-size: var(--caption-size);
        color: var(--text-3);
    }
    @media (min-width: 1024px) {
        .settings-layout {
            grid-template-columns: 210px minmax(0, 1fr);
        }
        .settings-nav {
            flex-direction: column;
            border-radius: var(--card-radius);
            padding: 8px;
            position: sticky;
            top: var(--sticky-top);
            overflow: visible;
        }
        .settings-nav-item {
            width: 100%;
        }
        .settings-savebar {
            bottom: var(--gap-section);
        }
    }
</style>
