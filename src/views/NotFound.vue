<script setup>
    import { useRouter } from 'vue-router';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import { useI18n } from '../i18n/index.js';
    const { t } = useI18n();
    const router = useRouter();
    const goBack = () => {
        if (window.history.length > 1) router.back();
        else router.push('/').catch(() => {});
    };
</script>

<template>
    <section class="not-found" aria-label="404">
        <div class="glass-regular not-found-card">
            <span class="not-found-icon" aria-hidden="true">
                <GlassIcon name="alert" :size="26" />
            </span>
            <p class="not-found-code">404</p>
            <h1>{{ t('notFound.title') }}</h1>
            <p class="not-found-desc">{{ t('notFound.description') }}</p>
            <p class="not-found-hint">{{ t('notFound.loginHint') }}</p>
            <div class="not-found-actions">
                <RouterLink to="/" class="not-found-btn not-found-btn--primary">
                    {{ t('notFound.backHome') }}
                </RouterLink>
                <button type="button" class="not-found-btn" @click="goBack">
                    {{ t('notFound.goBack') }}
                </button>
            </div>
        </div>
    </section>
</template>

<style scoped>
    .not-found {
        display: flex;
        justify-content: center;
        width: 100%;
        padding: var(--gap-public-section, 40px) var(--page-gutter, 16px);
    }
    .not-found-card {
        width: 100%;
        max-width: 520px;
        text-align: center;
        padding: 40px var(--card-pad);
        border-radius: var(--card-radius);
    }
    .not-found-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 56px;
        height: 56px;
        border-radius: var(--radius-pill);
        background: var(--surface-hover);
        color: var(--text-2);
    }
    .not-found-code {
        font-size: clamp(56px, 14vw, 88px);
        font-weight: 750;
        letter-spacing: -0.04em;
        line-height: 1;
        margin: 18px 0 0;
        color: var(--text-1);
    }
    .not-found h1 {
        font-size: var(--title-size, 20px);
        margin: var(--gap-stack) 0 8px;
        color: var(--text-1);
    }
    .not-found-desc {
        margin: 0;
        color: var(--text-2);
        font-size: var(--body-size);
        line-height: 1.6;
    }
    .not-found-hint {
        margin: 8px 0 0;
        color: var(--text-3);
        font-size: var(--caption-size);
        line-height: 1.6;
    }
    .not-found-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        justify-content: center;
        margin-top: 24px;
    }
    .not-found-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: var(--control-h);
        padding: 10px 22px;
        border: 1px solid var(--border-standard);
        border-radius: var(--radius-pill);
        background: transparent;
        color: var(--text-1);
        font-size: var(--body-size);
        font-weight: 600;
        text-decoration: none;
        cursor: pointer;
        transition: transform var(--duration-base) var(--ease-spring),
            background-color var(--duration-fast) var(--ease-out);
    }
    .not-found-btn:hover {
        background: var(--surface-hover);
    }
    .not-found-btn:active {
        transform: scale(0.97);
    }
    .not-found-btn--primary {
        border-color: transparent;
        background: var(--btn-primary-bg);
        color: var(--btn-primary-text);
    }
    .not-found-btn--primary:hover {
        background: var(--btn-primary-bg);
        opacity: 0.9;
    }
    @media (max-width: 560px) {
        .not-found-actions {
            flex-direction: column;
        }
        .not-found-btn {
            width: 100%;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .not-found-btn {
            transition: none;
        }
    }
</style>
