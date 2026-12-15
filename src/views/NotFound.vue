<script setup>
    import { useI18n } from '../i18n/index.js';
    const { t } = useI18n();
</script>

<template>
    <section class="not-found" aria-label="404">
        <p class="not-found-code">404</p>
        <h1>{{ t('notFound.title') }}</h1>
        <p class="not-found-desc">{{ t('notFound.description') }}</p>
    </section>
</template>

<style scoped>
    .not-found {
        text-align: center;
        padding: 48px var(--card-pad);
        max-width: 520px;
    }
    .not-found-code {
        font-size: clamp(72px, 16vw, 120px);
        font-weight: 750;
        letter-spacing: -0.04em;
        line-height: 1;
        margin: 0;
        color: var(--text-1);
    }
    .not-found h1 {
        font-size: 20px;
        margin: var(--gap-stack) 0 8px;
        color: var(--text-1);
    }
    .not-found-desc {
        margin: 0;
        color: var(--text-3);
        font-size: var(--body-size);
        line-height: 1.6;
    }
</style>
