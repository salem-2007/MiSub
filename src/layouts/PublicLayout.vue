<script setup>
    import { computed } from 'vue';
    import { storeToRefs } from 'pinia';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassMenu from '../components/glass/GlassMenu.vue';
    import { useThemeStore } from '../stores/theme.js';
    import { useVersionStore } from '../stores/version.js';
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
    const { currentVersion } = storeToRefs(useVersionStore());

    const themeItems = computed(() => [
        { id: 'system', label: t('shell.themeSystem'), icon: 'monitor', checked: themeMode.value === 'system' },
        { id: 'light', label: t('shell.themeLight'), icon: 'sun', checked: themeMode.value === 'light' },
        { id: 'dark', label: t('shell.themeDark'), icon: 'moon', checked: themeMode.value === 'dark' },
    ]);
    function scrollTop() {
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    }
    const languageItems = computed(() => [
        { id: 'zh-CN', label: '简体中文', checked: locale.value === 'zh-CN' },
        { id: 'en-US', label: 'English', checked: locale.value === 'en-US' },
    ]);
</script>

<template>
    <div class="public-shell" :class="{ 'public-shell--full': fullWidth }">
        <header v-if="!hideHeader" class="glass-regular glass-specular public-topbar">
            <div class="public-brand">
                <img v-if="!hideBranding" :src="logoUrl" alt="" width="28" height="28" />
                <span v-if="!hideBranding">{{ siteName }}</span>
            </div>
            <div class="public-actions">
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
                    <span v-if="currentVersion" class="public-footer-mono">
                        {{ t('shell.public.version', { version: currentVersion }) }}
                    </span>
                    <button type="button" class="public-footer-top" @click="scrollTop">
                        {{ t('shell.public.backToTop') }}
                    </button>
                </span>
            </div>
            <span v-if="!hideBranding" class="public-footer-mark" aria-hidden="true">{{ siteName }}</span>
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
        border-radius: var(--chrome-radius);
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 6px 10px 6px 16px;
        min-height: var(--topbar-h);
    }
    .public-brand {
        display: flex;
        align-items: center;
        gap: 10px;
        font-size: var(--brand-size);
        font-weight: 700;
        min-width: 0;
    }
    .public-actions {
        display: flex;
        align-items: center;
        gap: 2px;
        flex-shrink: 0;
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
    .public-footer-mono { font-family: var(--font-mono); font-size: 11px; letter-spacing: 0.02em; }
    .public-footer-top {
        border: 0; background: transparent; color: var(--text-3); font-size: 12px;
        min-height: var(--control-h); padding: 8px 6px; cursor: pointer;
        transition: color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-footer-top:active { transform: scale(0.97); }
    @media (hover: hover) and (pointer: fine) {
        .public-footer-top:hover { color: var(--text-1); text-decoration: underline; text-underline-offset: 3px; }
    }
    /* 超大低对比字标水印：底边裁切、无动画、aria-hidden */
    .public-footer-mark {
        display: block;
        text-align: center;
        font-size: clamp(88px, 18vw, 190px);
        font-weight: 800;
        letter-spacing: -0.04em;
        line-height: 0.78;
        color: var(--text-1);
        opacity: 0.055;
        transform: translateY(24%);
        pointer-events: none;
        user-select: none;
        white-space: nowrap;
    }
</style>
