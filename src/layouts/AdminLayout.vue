<script setup>
    import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
    import { RouterLink, useRoute, useRouter } from 'vue-router';
    import { storeToRefs } from 'pinia';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassMenu from '../components/glass/GlassMenu.vue';
    import GlassSheet from '../components/glass/GlassSheet.vue';
    import CommandPalette from './CommandPalette.vue';
    import { NAV_GROUPS, MOBILE_NAV_ITEMS, SETTINGS_SECTIONS, isNavItemActive } from '../router/navigation.js';
    import { useThemeStore, BACKGROUND_PRESETS } from '../stores/theme.js';
    import { useUIStore } from '../stores/ui.js';
    import { useDataStore } from '../stores/useDataStore.js';
    import { useSessionStore } from '../stores/session.js';
    import { useToastStore } from '../stores/toast.js';
    import { useI18n } from '../i18n/index.js';
    import logoUrl from '../assets/logo.svg';
    import { useGlass } from '../composables/useGlass.js';

    const { t, locale, setLocale } = useI18n();
    const route = useRoute();
    const router = useRouter();
    const themeStore = useThemeStore();
    const { themeMode, backgroundPreset } = storeToRefs(themeStore);
    const uiStore = useUIStore();
    const { sidebarCollapsed, commandOpen } = storeToRefs(uiStore);
    const dataStore = useDataStore();
    const { isDirty, saveState, settings } = storeToRefs(dataStore);
    const sessionStore = useSessionStore();
    const { showToast } = useToastStore();

    const moreOpen = ref(false);
    const { glassRef: topbarRef, onPointerMove: topbarSpecular } = useGlass({ refract: true, blur: 8 });
    const logoFailed = ref(false);

    const securityStatus = computed(
        () =>
            settings.value?.securityStatus ||
            sessionStore.subscriptionConfig?.securityStatus ||
            null
    );
    const isDefaultPassword = computed(
        () =>
            securityStatus.value?.defaultPassword === true ||
            sessionStore.securityWarning?.type === 'default_admin_password'
    );
    const isDefaultToken = computed(() => {
        const status = securityStatus.value;
        if (status) {
            return Boolean(
                status.hasDefaultToken ?? status.defaultTokens?.hasDefaultToken
            );
        }
        const s = settings.value || {};
        return s.mytoken === 'auto' || s.profileToken === 'profiles';
    });

    // settings.backgroundPreset 为权威，同步到 html[data-bg]
    watch(
        () => settings.value?.backgroundPreset,
        (preset) => {
            if (preset) themeStore.applyBackgroundPreset(preset);
        },
        { immediate: true }
    );
    watch(
        () => settings.value?.backgroundAnimation,
        (enabled) => {
            if (enabled !== undefined) themeStore.applyBackgroundAnimation(enabled);
        },
        { immediate: true }
    );

    const saveLabel = computed(() => {
        if (saveState.value === 'saving') return t('shell.saveSaving');
        if (isDirty.value) return t('shell.saveUnsaved');
        if (saveState.value === 'success') return t('shell.saveSaved');
        return '';
    });

    async function handleSave() {
        await dataStore.saveData();
    }
    async function handleDiscard() {
        await dataStore.fetchData(true);
        showToast(t('notices.discardedChanges'));
    }

    const themeItems = computed(() => [
        { id: 'system', label: t('shell.themeSystem'), icon: 'monitor', checked: themeMode.value === 'system' },
        { id: 'light', label: t('shell.themeLight'), icon: 'sun', checked: themeMode.value === 'light' },
        { id: 'dark', label: t('shell.themeDark'), icon: 'moon', checked: themeMode.value === 'dark' },
        { divider: true },
        ...BACKGROUND_PRESETS.map((preset) => ({
            id: `bg:${preset}`,
            label: `${t('shell.background')} · ${t(`shell.background${preset[0].toUpperCase()}${preset.slice(1)}`)}`,
            icon: 'eye',
            checked: backgroundPreset.value === preset,
        })),
    ]);
    async function onThemeSelect(item) {
        if (item.id.startsWith('bg:')) {
            const preset = item.id.slice(3);
            themeStore.applyBackgroundPreset(preset);
            try {
                await dataStore.saveSettings(
                    { backgroundPreset: preset },
                    { silent: true, preferencesOnly: true }
                );
            } catch {
                // 本机镜像已生效，服务端保存失败不打断使用
            }
            return;
        }
        themeStore.setThemeMode(item.id);
    }

    const languageItems = computed(() => [
        { id: 'zh-CN', label: '简体中文', checked: locale.value === 'zh-CN' },
        { id: 'en-US', label: 'English', checked: locale.value === 'en-US' },
    ]);

    function onGlobalKeydown(event) {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            commandOpen.value = !commandOpen.value;
        }
    }
    onMounted(() => window.addEventListener('keydown', onGlobalKeydown));
    onBeforeUnmount(() => window.removeEventListener('keydown', onGlobalKeydown));

    function goMore(path) {
        moreOpen.value = false;
        router.push(path).catch(() => {});
    }
</script>

<template>
    <div class="admin-shell" :class="{ 'admin-shell--collapsed': sidebarCollapsed }">
        <!-- 桌面玻璃侧栏 -->
        <aside class="glass-regular glass-specular admin-sidebar" :aria-label="t('nav.main')">
            <RouterLink to="/overview" class="admin-brand" :title="sidebarCollapsed ? 'MiSub' : undefined">
                <img v-if="!logoFailed" :src="logoUrl" alt="" width="30" height="30" @error="logoFailed = true" />
                <GlassIcon v-else name="globe" :size="26" />
                <span v-if="!sidebarCollapsed" class="admin-brand-name">MiSub</span>
            </RouterLink>

            <nav class="admin-nav stagger-in">
                <template v-for="group in NAV_GROUPS" :key="group.id">
                    <p v-if="!sidebarCollapsed" class="admin-nav-group">{{ t(group.labelKey) }}</p>
                    <template v-for="item in group.items" :key="item.id">
                        <RouterLink
                            :to="item.path"
                            class="admin-nav-item"
                            :class="{ 'admin-nav-item--active': isNavItemActive(item, route) }"
                            :title="sidebarCollapsed ? t(item.labelKey) : undefined"
                            :aria-label="t(item.labelKey)"
                        >
                            <GlassIcon :name="item.icon" :size="20" />
                            <span v-if="!sidebarCollapsed">{{ t(item.labelKey) }}</span>
                        </RouterLink>
                        <template v-if="item.children && !sidebarCollapsed">
                            <RouterLink
                                v-for="child in item.children"
                                :key="child.id"
                                :to="child.path"
                                class="admin-nav-item admin-nav-item--child"
                                :class="{ 'admin-nav-item--active': isNavItemActive(child, route) }"
                            >
                                <GlassIcon :name="child.icon" :size="17" />
                                <span>{{ t(child.labelKey) }}</span>
                            </RouterLink>
                        </template>
                    </template>
                </template>
            </nav>

            <button
                type="button"
                class="admin-collapse"
                :aria-label="sidebarCollapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')"
                @click="uiStore.toggleSidebar()"
            >
                <GlassIcon :name="sidebarCollapsed ? 'chevronsRight' : 'chevronsLeft'" :size="18" />
                <span v-if="!sidebarCollapsed">{{ t('shell.collapseSidebar') }}</span>
            </button>
        </aside>

        <div class="admin-main">
            <!-- 顶栏（折射关键元素） -->
            <header ref="topbarRef" class="glass-regular glass-specular admin-topbar" @pointermove="topbarSpecular">
                <RouterLink to="/overview" class="admin-topbar-brand">
                    <img v-if="!logoFailed" :src="logoUrl" alt="" width="26" height="26" @error="logoFailed = true" />
                    <span>MiSub</span>
                </RouterLink>

                <button type="button" class="admin-search" @click="commandOpen = true">
                    <GlassIcon name="search" :size="17" />
                    <span class="admin-search-text">{{ t('shell.searchPlaceholder') }}</span>
                    <kbd class="admin-search-kbd">⌘K</kbd>
                </button>

                <div class="admin-topbar-actions">
                    <span v-if="saveLabel" class="admin-save-state" role="status">{{ saveLabel }}</span>
                    <button
                        v-if="isDirty"
                        type="button"
                        class="admin-save-btn"
                        :disabled="saveState === 'saving'"
                        @click="handleSave"
                    >
                        {{ t('shell.saveNow') }}
                    </button>
                    <button v-if="isDirty" type="button" class="admin-discard-btn" @click="handleDiscard">
                        {{ t('shell.discard') }}
                    </button>
                    <RouterLink
                        to="/explore"
                        class="admin-icon-btn"
                        :aria-label="t('shell.publicPage')"
                        :title="t('shell.publicPage')"
                    >
                        <GlassIcon name="external" :size="19" />
                    </RouterLink>
                    <GlassMenu :items="themeItems" :label="t('shell.theme')" @select="onThemeSelect">
                        <template #trigger>
                            <GlassIcon
                                :name="themeMode === 'dark' ? 'moon' : themeMode === 'light' ? 'sun' : 'monitor'"
                                :size="19"
                            />
                        </template>
                    </GlassMenu>
                    <GlassMenu :items="languageItems" :label="t('shell.language')" @select="(i) => setLocale(i.id)">
                        <template #trigger>
                            <GlassIcon name="globe" :size="19" />
                        </template>
                    </GlassMenu>
                    <button
                        type="button"
                        class="admin-icon-btn"
                        :aria-label="t('shell.logout')"
                        :title="t('shell.logout')"
                        @click="sessionStore.logout()"
                    >
                        <GlassIcon name="logout" :size="19" />
                    </button>
                </div>
            </header>

            <main class="admin-content">
                <div v-if="isDefaultPassword" class="admin-banner admin-banner--danger" role="alert">
                    <GlassIcon name="shield" :size="18" />
                    <p>{{ t('shell.defaultPasswordBanner') }}</p>
                    <RouterLink to="/settings/security" class="admin-banner-link">{{ t('shell.goFix') }}</RouterLink>
                </div>
                <div v-if="isDefaultToken" class="admin-banner admin-banner--warning" role="alert">
                    <GlassIcon name="key" :size="18" />
                    <p>{{ t('shell.defaultTokenBanner') }}</p>
                    <RouterLink to="/settings/security?focus=tokens" class="admin-banner-link">
                        {{ t('shell.goFix') }}
                    </RouterLink>
                </div>
                <slot />
            </main>
        </div>

        <!-- 移动底部玻璃标签栏 -->
        <nav class="glass-regular admin-tabbar" :aria-label="t('nav.bottom')">
            <template v-for="item in MOBILE_NAV_ITEMS" :key="item.id">
                <button
                    v-if="!item.path"
                    type="button"
                    class="admin-tab"
                    :aria-label="t(item.labelKey)"
                    @click="moreOpen = true"
                >
                    <span class="admin-tab-icon"><GlassIcon :name="item.icon" :size="21" /></span>
                    <span>{{ t(item.labelKey) }}</span>
                </button>
                <RouterLink
                    v-else
                    :to="item.path"
                    class="admin-tab"
                    :class="{ 'admin-tab--active': isNavItemActive(item, route) }"
                >
                    <span class="admin-tab-icon"><GlassIcon :name="item.icon" :size="21" /></span>
                    <span>{{ t(item.labelKey) }}</span>
                </RouterLink>
            </template>
        </nav>

        <GlassSheet v-model:show="moreOpen" :title="t('shell.more')">
            <div class="admin-more-list">
                <button type="button" class="admin-more-item" @click="goMore('/rules')">
                    <GlassIcon name="rules" :size="19" /><span>{{ t('shell.rules') }}</span>
                </button>
                <button type="button" class="admin-more-item" @click="goMore('/data')">
                    <GlassIcon name="data" :size="19" /><span>{{ t('shell.data') }}</span>
                </button>
                <button type="button" class="admin-more-item" @click="goMore('/explore')">
                    <GlassIcon name="globe" :size="19" /><span>{{ t('shell.publicPage') }}</span>
                </button>
                <p class="admin-more-group">{{ t('shell.settings') }}</p>
                <button
                    v-for="section in SETTINGS_SECTIONS"
                    :key="section.id"
                    type="button"
                    class="admin-more-item"
                    @click="goMore(`/settings/${section.id}`)"
                >
                    <GlassIcon :name="section.icon" :size="19" /><span>{{ t(section.labelKey) }}</span>
                </button>
            </div>
        </GlassSheet>

        <CommandPalette v-model:show="commandOpen" />
    </div>
</template>

<style scoped>
    .admin-shell {
        min-height: 100dvh;
        display: flex;
        color: var(--text-1);
    }
    .admin-sidebar {
        display: none;
    }
    .admin-main {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
    }
    .admin-topbar {
        position: sticky;
        top: var(--chrome-offset);
        z-index: var(--z-nav);
        margin: var(--chrome-offset) var(--page-gutter) 0;
        border-radius: var(--chrome-radius);
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 6px 10px 6px 16px;
        min-height: var(--topbar-h);
    }
    .admin-topbar-brand {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-weight: 700;
        color: var(--text-1);
        text-decoration: none;
        flex-shrink: 0;
    }
    .admin-search {
        flex: 1;
        min-width: 0;
        max-width: var(--search-max);
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: var(--control-h);
        padding: 8px 14px;
        border: 0;
        border-radius: var(--radius-pill);
        background: var(--surface-hover);
        color: var(--text-3);
        font-size: var(--body-size);
        cursor: pointer;
        text-align: left;
    }
    .admin-search-text {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .admin-search-kbd {
        font-family: var(--font-mono);
        font-size: 11px;
        border: 1px solid var(--border-standard);
        border-radius: 6px;
        padding: 2px 6px;
        flex-shrink: 0;
    }
    .admin-topbar-actions {
        margin-left: auto;
        display: flex;
        align-items: center;
        gap: 2px;
        flex-shrink: 0;
    }
    .admin-save-state {
        font-size: var(--micro-size);
        color: var(--text-3);
        padding: 0 6px;
        white-space: nowrap;
    }
    .admin-save-btn {
        min-height: var(--control-h);
        padding: 8px 16px;
        border: 0;
        border-radius: var(--radius-pill);
        background: var(--btn-primary-bg);
        color: var(--btn-primary-text);
        font-size: var(--caption-size);
        font-weight: 650;
        cursor: pointer;
    }
    .admin-discard-btn {
        min-height: var(--control-h);
        padding: 8px 12px;
        border: 0;
        border-radius: var(--radius-pill);
        background: transparent;
        color: var(--text-2);
        font-size: var(--caption-size);
        cursor: pointer;
    }
    .admin-icon-btn {
        width: var(--icon-btn);
        height: var(--icon-btn);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: var(--radius-pill);
        background: transparent;
        color: var(--text-2);
        cursor: pointer;
    }
    .admin-icon-btn:hover {
        background: var(--surface-hover);
        color: var(--text-1);
    }
    .admin-content {
        width: 100%;
        max-width: var(--layout-max-admin);
        margin: 0 auto;
        padding: var(--page-pad-top) var(--page-gutter) calc(var(--mobile-nav-height) + 28px);
        min-width: 0;
    }
    .admin-banner {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px var(--card-pad-sm);
        border-radius: var(--inner-radius);
        margin-bottom: var(--gap-grid);
        font-size: var(--body-size);
    }
    .admin-banner p {
        flex: 1;
        margin: 0;
        min-width: 0;
    }
    .admin-banner--danger {
        background: var(--danger-soft);
        color: var(--danger);
        border: 1px solid var(--danger-soft);
    }
    .admin-banner--warning {
        background: var(--warning-soft);
        color: var(--warning);
        border: 1px solid var(--warning-soft);
    }
    .admin-banner-link {
        flex-shrink: 0;
        font-weight: 650;
        color: inherit;
        text-underline-offset: 3px;
        padding: 10px 6px;
    }
    .admin-tabbar {
        position: fixed;
        z-index: var(--z-nav);
        left: var(--page-gutter);
        right: var(--page-gutter);
        bottom: max(env(safe-area-inset-bottom, 0px), var(--chrome-offset));
        border-radius: var(--chrome-radius);
        display: flex;
        padding: 6px;
    }
    .admin-tab {
        flex: 1;
        min-height: var(--control-h-lg);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 2px;
        border: 0;
        border-radius: var(--card-radius);
        background: transparent;
        color: var(--text-3);
        font-size: var(--label-size);
        text-decoration: none;
        cursor: pointer;
        transition: transform var(--duration-base) var(--ease-spring), color var(--duration-fast) var(--ease-out);
    }
    .admin-tab:active {
        transform: scale(0.96);
    }
    .admin-tab-icon {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 48px;
        height: 28px;
        border-radius: var(--radius-pill);
    }
    .admin-tab--active {
        color: var(--text-1);
        font-weight: 650;
    }
    .admin-tab--active .admin-tab-icon {
        background: var(--surface-active);
    }
    .admin-more-list {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .admin-more-group {
        font-size: var(--label-size);
        font-weight: 650;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--text-3);
        margin: 14px 12px 4px;
    }
    .admin-more-item {
        display: flex;
        align-items: center;
        gap: 12px;
        min-height: var(--control-h);
        padding: 10px 12px;
        border: 0;
        border-radius: var(--item-radius);
        background: transparent;
        color: var(--text-1);
        font-size: 15px;
        text-align: left;
        cursor: pointer;
    }
    .admin-more-item:hover {
        background: var(--surface-hover);
    }

    @media (min-width: 1024px) {
        .admin-sidebar {
            display: flex;
            flex-direction: column;
            width: var(--sidebar-w);
            flex-shrink: 0;
            position: sticky;
            top: var(--chrome-offset);
            height: calc(100dvh - 2 * var(--chrome-offset));
            margin: var(--chrome-offset) 0 var(--chrome-offset) var(--page-gutter);
            border-radius: var(--chrome-radius);
            padding: 18px 12px 12px;
            overflow-y: auto;
            transition: width var(--duration-slow) var(--ease-out);
        }
        .admin-shell--collapsed .admin-sidebar {
            width: var(--sidebar-w-collapsed);
        }
        .admin-brand {
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 4px 10px 16px;
            color: var(--text-1);
            text-decoration: none;
            font-size: var(--brand-size);
            font-weight: 700;
        }
        .admin-shell--collapsed .admin-brand {
            justify-content: center;
            padding-inline: 0;
        }
        .admin-nav {
            flex: 1;
            display: flex;
            flex-direction: column;
            gap: 2px;
        }
        .admin-nav-group {
            font-size: var(--label-size);
            font-weight: 650;
            letter-spacing: 0.06em;
            text-transform: uppercase;
            color: var(--text-3);
            margin: 14px 12px 6px;
        }
        .admin-nav-item {
            display: flex;
            align-items: center;
            gap: 12px;
            min-height: var(--control-h);
            padding: 10px 12px;
            border-radius: var(--radius-pill);
            color: var(--text-2);
            font-size: var(--body-size);
            font-weight: 550;
            text-decoration: none;
            transition: background-color var(--duration-fast) var(--ease-out),
                color var(--duration-fast) var(--ease-out), transform var(--duration-base) var(--ease-spring);
        }
        .admin-nav-item:hover {
            background: var(--surface-hover);
            color: var(--text-1);
        }
        .admin-nav-item:active {
            transform: scale(0.98);
        }
        .admin-nav-item--active {
            background: var(--surface-active);
            color: var(--text-1);
            font-weight: 650;
        }
        .admin-nav-item--child {
            margin-left: 22px;
            min-height: 40px;
            font-size: var(--caption-size);
            color: var(--text-3);
        }
        .admin-nav-item--child.admin-nav-item--active {
            color: var(--text-1);
        }
        .admin-shell--collapsed .admin-nav-item {
            justify-content: center;
            padding-inline: 0;
        }
        .admin-collapse {
            display: flex;
            align-items: center;
            gap: 10px;
            min-height: var(--control-h);
            padding: 10px 12px;
            border: 0;
            border-radius: var(--radius-pill);
            background: transparent;
            color: var(--text-3);
            font-size: var(--caption-size);
            cursor: pointer;
        }
        .admin-collapse:hover {
            background: var(--surface-hover);
            color: var(--text-1);
        }
        .admin-shell--collapsed .admin-collapse {
            justify-content: center;
        }
        .admin-topbar-brand {
            display: none;
        }
        .admin-content {
            padding-bottom: var(--page-pad-bottom);
        }
        .admin-tabbar {
            display: none;
        }
    }
    @media (max-width: 560px) {
        .admin-search-text,
        .admin-search-kbd,
        .admin-save-state {
            display: none;
        }
        .admin-search {
            flex: 0 0 auto;
            padding: 8px 12px;
        }
        .admin-discard-btn {
            display: none;
        }
        .admin-topbar-brand span {
            display: none;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .admin-tab,
        .admin-nav-item,
        .admin-sidebar {
            transition: none;
        }
    }
</style>
