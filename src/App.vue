<script setup>
    import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
    import { useRoute, useRouter } from 'vue-router';
    import { storeToRefs } from 'pinia';
    import RouteErrorBoundary from './components/ui/RouteErrorBoundary.vue';
    import ConfirmDialog from './components/ui/ConfirmDialog.vue';
    import RouteProgress from './components/ui/RouteProgress.vue';
    import AdminLayout from './layouts/AdminLayout.vue';
    import PublicLayout from './layouts/PublicLayout.vue';
    import AuthLayout from './layouts/AuthLayout.vue';
    import { useThemeStore } from './stores/theme.js';
    import { useSessionStore } from './stores/session.js';
    import { useToastStore } from './stores/toast.js';
    import { useDataStore } from './stores/useDataStore.js';
    import { useVersionStore } from './stores/version.js';
    import { detectLegacyD1 } from './lib/api.js';
    import { useI18n } from './i18n/index.js';
    import { configureAuthGuard, translateRouteTitle } from './router/index.js';
    import { installRoutePrefetch, prefetchAllRoutes } from './utils/route-prefetch.js';
    import { readSessionPreference, writeSessionPreference } from './utils/session-preference.js';

    const Toast = defineAsyncComponent(() => import('./components/ui/Toast.vue'));
    const BrandSplash = defineAsyncComponent(() => import('./components/BrandSplash.vue'));
    const ScrollToTop = defineAsyncComponent(() => import('./components/ui/ScrollToTop.vue'));
    const LegacyD1MigrationModal = defineAsyncComponent(
        () => import('./components/modals/LegacyD1MigrationModal.vue')
    );
    const VersionChangelogModal = defineAsyncComponent(
        () => import('./components/modals/VersionChangelogModal.vue')
    );

    const route = useRoute();
    const router = useRouter();
    const { t, locale } = useI18n();
    const themeStore = useThemeStore();
    const sessionStore = useSessionStore();
    const { sessionState } = storeToRefs(sessionStore);
    const toastStore = useToastStore();
    const dataStore = useDataStore();
    const versionStore = useVersionStore();
    const {
        showModal: showVersionChangelogModal,
        showUpdateNotice,
        latestRelease: versionReleaseInfo,
        currentVersion,
    } = storeToRefs(versionStore);

    const navPending = ref(false);
    // 品牌启动画面：每会话一次、reduced-motion 直接进入、内容在下层照常加载
    const showSplash = ref(
        typeof window !== 'undefined' &&
            !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
            !readSessionPreference('misub:splash-seen')
    );
    function dismissSplash() {
        showSplash.value = false;
        writeSessionPreference('misub:splash-seen', '1');
    }
    function onVisibilityChange() {
        document.documentElement.dataset.bgPaused = document.hidden ? 'true' : 'false';
    }
    router.beforeEach((to, from) => {
        if (to.path !== from.path) navPending.value = true;
        return true;
    });
    router.afterEach(() => {
        navPending.value = false;
    });
    router.onError(() => {
        navPending.value = false;
    });

    const isLoggedIn = computed(() => sessionState.value === 'loggedIn');
    const isLoading = computed(() => sessionState.value === 'loading');
    const isPublicRoute = computed(() => route.meta.isPublic && route.name !== 'Entrance');
    const isEntranceRoute = computed(() => route.name === 'Entrance');

    const loginPath = computed(() => {
        const rawPath = sessionStore.publicConfig?.customLoginPath;
        if (typeof rawPath === 'string' && rawPath.trim()) {
            const normalized = rawPath.trim().replace(/^\/+/, '');
            if (normalized && normalized !== 'login') return `/${normalized}`;
        }
        const rememberedPath = readSessionPreference('misub:login-path');
        if (rememberedPath && rememberedPath.startsWith('/')) return rememberedPath;
        return '/login';
    });
    configureAuthGuard(() => ({ state: sessionState.value, loginPath: loginPath.value }));

    const customPage = computed(() => sessionStore.publicConfig?.customPage || {});
    const hideBranding = computed(
        () => !isLoggedIn.value && customPage.value.enabled === true && customPage.value.hideBranding === true
    );
    const hideHeader = computed(
        () => !isLoggedIn.value && customPage.value.enabled === true && customPage.value.hideHeader === true
    );
    const hideFooter = computed(
        () => !isLoggedIn.value && customPage.value.enabled === true && customPage.value.hideFooter === true
    );
    const publicFullWidth = computed(
        () => isPublicRoute.value && customPage.value.enabled === true && customPage.value.useDefaultLayout === false
    );

    const showLegacyD1MigrationModal = ref(false);
    const legacyD1Details = ref({ hasLegacySubscriptions: false, hasLegacyProfiles: false });
    const pendingVersionModal = ref(false);
    let disposeRoutePrefetch = null;

    const redirectUnauthenticatedRoute = () => {
        if (sessionState.value !== 'loggedOut' || !route.meta?.requiresAuth) return;
        if (route.path === loginPath.value) return;
        router.replace({ path: loginPath.value, query: { redirect: route.fullPath } }).catch(() => {});
    };
    const handleUnauthorized = async () => {
        const changed = await sessionStore.handleUnauthorized();
        if (!changed) return;
        toastStore.showToast(t('settings.authFailedRelogin'), 'error');
        redirectUnauthenticatedRoute();
    };

    onMounted(async () => {
        window.addEventListener('misub:unauthorized', handleUnauthorized);
        document.addEventListener('visibilitychange', onVisibilityChange);
        // 启动画面迟到保护：chunk 加载过慢则直接进入，不在内容可用后才弹出
        if (showSplash.value) setTimeout(dismissSplash, 1250);
        themeStore.initTheme();
        disposeRoutePrefetch = installRoutePrefetch(router);
        const runIdle = window.requestIdleCallback || ((fn) => window.setTimeout(fn, 1200));
        runIdle(() => prefetchAllRoutes(router));
        await sessionStore.checkSession();
    });
    onUnmounted(() => {
        window.removeEventListener('misub:unauthorized', handleUnauthorized);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        disposeRoutePrefetch?.();
    });

    watch(
        () => [route.fullPath, hideBranding.value, locale.value],
        () => {
            if (typeof document === 'undefined') return;
            const rawTitle = translateRouteTitle(route, t);
            document.title = hideBranding.value
                ? rawTitle || document.title || ''
                : rawTitle
                  ? `${rawTitle} - MISUB`
                  : 'MISUB';
        },
        { immediate: true }
    );

    watch(
        sessionState,
        async (value) => {
            if (value !== 'loggedIn') return;
            await dataStore.fetchData();
            try {
                const result = await detectLegacyD1();
                if (result?.success && result.data?.hasLegacyData) {
                    legacyD1Details.value = result.data;
                    showLegacyD1MigrationModal.value = true;
                }
            } catch {
                // 非阻塞检查
            }
            try {
                await versionStore.checkVersion(showLegacyD1MigrationModal.value);
            } catch {
                // 非阻塞检查
            }
        },
        { immediate: true }
    );
    watch([sessionState, () => route.fullPath, loginPath], redirectUnauthenticatedRoute, {
        immediate: true,
    });

    async function handleLegacyD1MigrationSuccess() {
        showLegacyD1MigrationModal.value = false;
        await dataStore.fetchData(true);
        if (pendingVersionModal.value) versionStore.openModal();
    }
    function handleLegacyD1MigrationClose(value) {
        showLegacyD1MigrationModal.value = value;
        if (!value && pendingVersionModal.value) versionStore.openModal();
    }
</script>

<template>
    <div class="app-root">
        <RouteProgress :active="navPending" />
        <BrandSplash v-if="showSplash" @done="dismissSplash" />

        <div v-if="isLoading" class="app-loading" role="status" aria-live="polite">
            <div class="app-loading-card surface-card"></div>
            <div class="app-loading-lines">
                <span></span><span></span><span></span>
            </div>
        </div>

        <AdminLayout v-else-if="isLoggedIn && !isPublicRoute && !isEntranceRoute">
            <div
                v-if="showUpdateNotice && versionReleaseInfo"
                class="app-update-notice"
                role="status"
            >
                <div>
                    <p>{{ t('notices.updateAvailable', { version: versionReleaseInfo.tag_name }) }}</p>
                    <p class="app-update-current">
                        {{ t('notices.currentVersion', { version: currentVersion }) }}
                    </p>
                    <a
                        v-if="versionReleaseInfo.html_url"
                        :href="versionReleaseInfo.html_url"
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        {{ t('actions.viewReleaseNotes') }}
                    </a>
                </div>
                <button type="button" @click="showUpdateNotice = false">
                    {{ t('actions.gotIt') }}
                </button>
            </div>
            <router-view v-slot="{ Component }">
                <Transition name="fade" mode="out-in">
                    <RouteErrorBoundary :reset-key="route.fullPath">
                        <component :is="Component" />
                    </RouteErrorBoundary>
                </Transition>
            </router-view>
        </AdminLayout>

        <PublicLayout
            v-else-if="isPublicRoute"
            :hide-branding="hideBranding"
            :hide-header="hideHeader"
            :hide-footer="hideFooter"
            :full-width="publicFullWidth"
        >
            <router-view v-slot="{ Component }">
                <Transition name="fade" mode="out-in">
                    <RouteErrorBoundary :reset-key="route.fullPath">
                        <component :is="Component" />
                    </RouteErrorBoundary>
                </Transition>
            </router-view>
        </PublicLayout>

        <AuthLayout v-else>
            <router-view v-slot="{ Component }">
                <RouteErrorBoundary :reset-key="route.fullPath">
                    <component :is="Component" />
                </RouteErrorBoundary>
            </router-view>
        </AuthLayout>

        <Toast />
        <ConfirmDialog />
        <LegacyD1MigrationModal
            :show="showLegacyD1MigrationModal"
            :details="legacyD1Details"
            @update:show="handleLegacyD1MigrationClose"
            @success="handleLegacyD1MigrationSuccess"
        />
        <VersionChangelogModal
            :show="showVersionChangelogModal"
            :release="versionReleaseInfo || {}"
            :current-version="currentVersion"
            @update:show="versionStore.closeModal"
            @confirm="versionStore.closeModal"
            @suppress="versionStore.suppressUpdateModal"
        />
        <ScrollToTop v-if="isLoggedIn || isPublicRoute" />
    </div>
</template>

<style>
    .app-root {
        min-height: 100dvh;
        color: var(--text-1);
    }
    .app-loading {
        min-height: 100dvh;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 22px;
        padding: 24px;
    }
    .app-loading-card {
        width: min(420px, 100%);
        height: 180px;
        border-radius: var(--radius-3xl);
        opacity: 0.7;
    }
    .app-loading-lines {
        display: flex;
        flex-direction: column;
        gap: 10px;
        width: min(320px, 100%);
    }
    .app-loading-lines span {
        height: 12px;
        border-radius: var(--radius-pill);
        background: var(--surface-hover);
    }
    .app-loading-lines span:nth-child(2) {
        width: 78%;
    }
    .app-loading-lines span:nth-child(3) {
        width: 56%;
    }
    .app-update-notice {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 16px;
        padding: 14px 18px;
        border-radius: var(--radius-lg);
        background: var(--warning-soft);
        color: var(--warning);
        margin-bottom: 14px;
        font-size: 14px;
    }
    .app-update-notice p {
        margin: 0;
        font-weight: 600;
    }
    .app-update-notice .app-update-current {
        font-weight: 400;
        opacity: 0.85;
        margin-top: 2px;
    }
    .app-update-notice a {
        color: inherit;
        text-underline-offset: 3px;
    }
    .app-update-notice button {
        border: 0;
        background: transparent;
        color: inherit;
        font-weight: 650;
        min-height: 44px;
        padding: 8px 10px;
        cursor: pointer;
        flex-shrink: 0;
    }
    /* 页面切换：入场 200ms、退出更快 140ms，只动 opacity/translateY */
    .fade-enter-active { transition: opacity var(--duration-base) var(--ease-out), transform var(--duration-base) var(--ease-out); }
    .fade-leave-active { transition: opacity var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out); }
    .fade-enter-from { opacity: 0; transform: translateY(6px); }
    .fade-leave-to { opacity: 0; transform: translateY(-4px); }
    @media (prefers-reduced-motion: reduce) {
        .fade-enter-from, .fade-leave-to { transform: none; }
    }
</style>
