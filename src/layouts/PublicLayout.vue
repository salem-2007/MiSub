<script setup>
    import { computed, onMounted, onUnmounted, ref } from 'vue';
    import { storeToRefs } from 'pinia';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassMenu from '../components/glass/GlassMenu.vue';
    import { useThemeStore } from '../stores/theme.js';
        import { useI18n } from '../i18n/index.js';
    import logoUrl from '../assets/logo.svg';

    const props = defineProps({
        siteName: { type: String, default: 'MiSub' },
        hideBranding: { type: Boolean, default: false },
        hideHeader: { type: Boolean, default: false },
        hideFooter: { type: Boolean, default: false },
        fullWidth: { type: Boolean, default: false },
    });

    const { t, locale, setLocale } = useI18n();
    const themeStore = useThemeStore();
    const { themeMode } = storeToRefs(themeStore);

    const themeItems = computed(() => [
        { id: 'system', label: t('shell.themeSystem'), icon: 'monitor', checked: themeMode.value === 'system' },
        { id: 'light', label: t('shell.themeLight'), icon: 'sun', checked: themeMode.value === 'light' },
        { id: 'dark', label: t('shell.themeDark'), icon: 'moon', checked: themeMode.value === 'dark' },
    ]);
    function scrollTop() {
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    }
    const GITHUB_REPO_URL = 'https://github.com/salem-2007/MiSub';
    const dockNav = computed(() => [
        { id: 'public-profiles', label: t('shell.public.navProfiles') },
        { id: 'public-clients', label: t('shell.public.navClients') },
        { id: 'public-faq', label: t('shell.public.navFaq') },
        { id: 'public-guestbook', label: t('shell.public.navGuestbook') },
    ]);
    const activeSection = ref('');
    function scrollToSection(id) {
        const el = document.getElementById(id);
        if (!el) return;
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
        activeSection.value = id;
    }
    // 滚动后导航栏加深：更高不透明度 + 强模糊 + 更强边框，内容不透出
    const scrolled = ref(false);
    let sectionObserver = null;
    function onScroll() {
        scrolled.value = window.scrollY > 8;
    }
    onMounted(() => {
        onScroll();
        window.addEventListener('scroll', onScroll, { passive: true });
        if ('IntersectionObserver' in window) {
            sectionObserver = new IntersectionObserver(
                (entries) => {
                    for (const entry of entries) {
                        if (entry.isIntersecting) activeSection.value = entry.target.id;
                    }
                },
                { rootMargin: '-30% 0px -60% 0px' }
            );
            const observeSections = () => {
                for (const item of dockNav.value) {
                    const el = document.getElementById(item.id);
                    if (el) sectionObserver.observe(el);
                }
            };
            observeSections();
            setTimeout(observeSections, 800);
        }
    });
    onUnmounted(() => {
        window.removeEventListener('scroll', onScroll);
        sectionObserver?.disconnect();
    });
    const languageItems = computed(() => [
        { id: 'zh-CN', label: '简体中文', checked: locale.value === 'zh-CN' },
        { id: 'en-US', label: 'English', checked: locale.value === 'en-US' },
    ]);
</script>

<template>
    <div class="public-shell" :class="{ 'public-shell--full': fullWidth }">
        <header
            v-if="!hideHeader"
            class="glass-regular glass-specular public-topbar"
            :class="{ 'is-scrolled': scrolled }"
        >
            <div class="public-brand">
                <img v-if="!hideBranding" :src="logoUrl" alt="" width="28" height="28" />
                <span v-if="!hideBranding">{{ siteName }}</span>
            </div>
            <nav class="public-dock-nav" :aria-label="siteName">
                <button
                    v-for="item in dockNav"
                    :key="item.id"
                    type="button"
                    class="public-dock-link"
                    :class="{ 'is-active': activeSection === item.id }"
                    @click="scrollToSection(item.id)"
                >
                    {{ item.label }}
                </button>
            </nav>
            <div class="public-actions">
                <a
                    class="public-dock-github"
                    :href="GITHUB_REPO_URL"
                    target="_blank"
                    rel="noopener noreferrer"
                    :aria-label="t('shell.public.githubRepo')"
                    :title="t('shell.public.githubRepo')"
                >
                    <GlassIcon name="github" :size="19" />
                </a>
                <GlassMenu :items="languageItems" :label="t('shell.language')" @select="(i) => setLocale(i.id)">
                    <template #trigger><GlassIcon name="globe" :size="19" /></template>
                </GlassMenu>
                <GlassMenu
                    :items="themeItems"
                    :label="t('shell.theme')"
                    @select="(i) => themeStore.setThemeMode(i.id)"
                >
                    <template #trigger>
                        <GlassIcon
                            :name="themeMode === 'dark' ? 'moon' : themeMode === 'light' ? 'sun' : 'monitor'"
                            :size="19"
                        />
                    </template>
                </GlassMenu>
            </div>
        </header>

        <main class="public-main">
            <slot />
        </main>

        <footer v-if="!hideFooter" class="public-footer">
            <div class="public-footer-row">
                <span v-if="!hideBranding" class="public-footer-brand">{{ siteName }}</span>
                <span class="public-footer-meta">
                    <a
                        class="public-footer-github"
                        :href="GITHUB_REPO_URL"
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        <GlassIcon name="github" :size="17" />
                        <span>{{ t('shell.public.githubRepo') }}</span>
                    </a>
                    <button type="button" class="public-footer-top" @click="scrollTop">
                        {{ t('shell.public.backToTop') }}
                    </button>
                </span>
            </div>
        </footer>
    </div>
</template>

<style scoped>
    .public-shell {
        min-height: 100dvh;
        display: flex;
        flex-direction: column;
        color: var(--text-1);
    }
    .public-topbar {
        position: sticky;
        top: var(--chrome-offset);
        z-index: var(--z-nav);
        margin: var(--chrome-offset) auto 0;
        width: min(var(--layout-max-public), calc(100% - 2 * var(--page-gutter)));
        border-radius: 999px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px 6px 16px;
        min-height: var(--topbar-h);
        transition:
            background-color var(--duration-base) var(--ease-out),
            border-color var(--duration-base) var(--ease-out),
            box-shadow var(--duration-base) var(--ease-out);
    }
    /* 滚动状态：背景接近实底 + 强 backdrop blur + 强边框，滚动内容不透出、不与导航文字重叠 */
    .public-topbar.is-scrolled {
        background: color-mix(in srgb, var(--surface-1) 90%, transparent);
        -webkit-backdrop-filter: blur(28px) saturate(180%);
        backdrop-filter: blur(28px) saturate(180%);
        border-color: var(--border-strong);
        box-shadow: var(--glass-highlight), var(--shadow-lg, var(--shadow-md));
    }
    @media (prefers-reduced-transparency: reduce) {
        .public-topbar.is-scrolled {
            background: var(--glass-solid);
            -webkit-backdrop-filter: none;
            backdrop-filter: none;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .public-topbar { transition: none; }
    }
    .public-brand {
        display: flex;
        align-items: center;
        gap: 10px;
        font-size: var(--brand-size);
        font-weight: 700;
        min-width: 0;
    }
    .public-dock-nav {
        display: flex;
        align-items: center;
        gap: 2px;
        margin: 0 auto;
        min-width: 0;
        overflow-x: auto;
        scrollbar-width: none;
    }
    .public-dock-nav::-webkit-scrollbar { display: none; }
    .public-dock-link {
        border: 0; background: transparent; color: var(--text-2);
        font-size: 13px; font-weight: 600; white-space: nowrap;
        min-height: 44px; padding: 8px 12px; border-radius: 999px; cursor: pointer;
        transition: color var(--duration-fast) var(--ease-out), background-color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-dock-link.is-active { color: var(--text-1); background: var(--surface-2, var(--glass-solid)); }
    .public-dock-link:active { transform: scale(0.97); }
    @media (hover: hover) and (pointer: fine) {
        .public-dock-link:hover { color: var(--text-1); }
    }
    .public-actions {
        display: flex;
        align-items: center;
        gap: 2px;
        flex-shrink: 0;
    }
    .public-dock-github {
        display: inline-flex; align-items: center; justify-content: center;
        width: 44px; height: 44px; border-radius: 999px; color: var(--text-2);
        transition: color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-dock-github:active { transform: scale(0.97); }
    @media (hover: hover) and (pointer: fine) {
        .public-dock-github:hover { color: var(--text-1); }
    }
    @media (max-width: 640px) {
        .public-topbar { padding: 4px 6px 4px 10px; gap: 2px; }
        .public-brand span { display: none; }
        .public-dock-link { padding: 8px 6px; font-size: 12px; }
        .public-dock-github { width: 38px; }
    }
    .public-main {
        flex: 1;
        width: min(calc(var(--layout-max-public) + 2 * var(--page-gutter)), 100%);
        margin: 0 auto;
        padding: var(--page-pad-top) var(--page-gutter) var(--gap-public-section);
        min-width: 0;
    }
    .public-shell--full .public-main {
        width: 100%;
        padding: 0;
    }
    .public-footer {
        position: relative;
        overflow: hidden;
        border-top: 1px solid var(--border-subtle);
        margin-top: var(--gap-section);
        padding: var(--gap-section) var(--page-gutter) 0;
        color: var(--text-3);
        font-size: var(--micro-size);
    }
    .public-footer-row {
        max-width: var(--layout-max-public);
        margin: 0 auto;
        position: relative;
        z-index: 1;
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 16px;
        flex-wrap: wrap;
        padding-bottom: calc(18px + env(safe-area-inset-bottom, 0px));
    }
    .public-footer-brand { color: var(--text-2); font-weight: 650; font-size: var(--caption-size); }
    .public-footer-meta { display: inline-flex; align-items: center; gap: 16px; margin-left: auto; }
    .public-footer-top {
        border: 0; background: transparent; color: var(--text-3); font-size: 12px;
        min-height: var(--control-h); padding: 8px 6px; cursor: pointer;
        transition: color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-footer-github {
        display: inline-flex; align-items: center; gap: 7px;
        min-height: 44px; padding: 8px 6px; color: var(--text-3);
        font-size: 12px; font-weight: 600; text-decoration: none;
        transition: color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-footer-github:active { transform: scale(0.97); }
    @media (hover: hover) and (pointer: fine) {
        .public-footer-github:hover { color: var(--text-1); text-decoration: underline; text-underline-offset: 3px; }
    }
    .public-footer-top:active { transform: scale(0.97); }
    @media (hover: hover) and (pointer: fine) {
        .public-footer-top:hover { color: var(--text-1); text-decoration: underline; text-underline-offset: 3px; }
    }
</style>
