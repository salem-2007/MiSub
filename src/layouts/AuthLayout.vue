<script setup>
    import { computed } from 'vue';
    import { storeToRefs } from 'pinia';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassMenu from '../components/glass/GlassMenu.vue';
    import { useThemeStore } from '../stores/theme.js';
    import { useI18n } from '../i18n/index.js';

    /**
     * 登录外壳：居中单玻璃面板。伪装行为由路由层决定（自定义路径不匹配时
     * 根本不会渲染到这里），本外壳不做品牌化展示。
     */
    const { t } = useI18n();
    const themeStore = useThemeStore();
    const { themeMode } = storeToRefs(themeStore);
    const themeItems = computed(() => [
        { id: 'system', label: t('shell.themeSystem'), icon: 'monitor', checked: themeMode.value === 'system' },
        { id: 'light', label: t('shell.themeLight'), icon: 'sun', checked: themeMode.value === 'light' },
        { id: 'dark', label: t('shell.themeDark'), icon: 'moon', checked: themeMode.value === 'dark' },
    ]);
</script>

<template>
    <div class="auth-shell">
        <div class="auth-theme">
            <GlassMenu :items="themeItems" :label="t('shell.theme')" @select="(i) => themeStore.setThemeMode(i.id)">
                <template #trigger>
                    <GlassIcon
                        :name="themeMode === 'dark' ? 'moon' : themeMode === 'light' ? 'sun' : 'monitor'"
                        :size="19"
                    />
                </template>
            </GlassMenu>
        </div>
        <main class="auth-main">
            <slot />
        </main>
    </div>
</template>

<style scoped>
    .auth-shell {
        min-height: 100dvh;
        display: flex;
        flex-direction: column;
        color: var(--text-1);
    }
    .auth-theme {
        display: flex;
        justify-content: flex-end;
        padding: var(--chrome-offset) var(--page-gutter) 0;
    }
    .auth-main {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: var(--page-pad-top) var(--page-gutter) calc(32px + env(safe-area-inset-bottom, 0px));
        min-width: 0;
    }
</style>
