<script setup>
    import { ref, watch } from 'vue';
    import { useI18n } from '@/i18n/index.js';
    import GlassIcon from '../glass/GlassIcon.vue';

    const props = defineProps({
        resetKey: {
            type: [String, Number],
            default: '',
        },
    });

    const { t } = useI18n();

    const hasError = ref(false);

    const reset = () => {
        hasError.value = false;
    };

    watch(
        () => props.resetKey,
        () => {
            reset();
        }
    );

    const handleReload = () => {
        window.location.reload();
    };

    const errorCaptured = () => {
        // 只展示通用文案，不把原始错误信息/堆栈暴露到页面
        hasError.value = true;
        return false;
    };

    defineExpose({ reset, errorCaptured });
</script>

<template>
    <div v-if="hasError" class="route-error" role="alert">
        <div class="glass-regular route-error-card">
            <span class="route-error-icon" aria-hidden="true">
                <GlassIcon name="alert" :size="24" />
            </span>
            <h2>{{ t('common.routeLoadError') }}</h2>
            <p>{{ t('common.routeLoadErrorHint') }}</p>
            <div class="route-error-actions">
                <button type="button" class="route-error-btn route-error-btn--primary" @click="handleReload">
                    {{ t('common.reload') }}
                </button>
                <RouterLink to="/" class="route-error-btn">{{ t('notFound.backHome') }}</RouterLink>
            </div>
        </div>
    </div>
    <slot v-else />
</template>

<script>
    export default {
        errorCaptured(err) {
            return this.$.exposed.errorCaptured(err);
        },
    };
</script>

<style scoped>
    .route-error {
        display: flex;
        justify-content: center;
        width: 100%;
        padding: var(--gap-public-section, 40px) var(--page-gutter, 16px);
    }
    .route-error-card {
        width: 100%;
        max-width: 480px;
        text-align: center;
        padding: 36px var(--card-pad);
        border-radius: var(--card-radius);
    }
    .route-error-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 52px;
        height: 52px;
        border-radius: var(--radius-pill);
        background: var(--danger-soft);
        color: var(--danger);
    }
    .route-error-card h2 {
        font-size: var(--title-size, 20px);
        margin: 16px 0 8px;
        color: var(--text-1);
    }
    .route-error-card p {
        margin: 0;
        color: var(--text-2);
        font-size: var(--body-size);
        line-height: 1.6;
    }
    .route-error-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        justify-content: center;
        margin-top: 22px;
    }
    .route-error-btn {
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
    .route-error-btn:hover {
        background: var(--surface-hover);
    }
    .route-error-btn:active {
        transform: scale(0.97);
    }
    .route-error-btn--primary {
        border-color: transparent;
        background: var(--btn-primary-bg);
        color: var(--btn-primary-text);
    }
    .route-error-btn--primary:hover {
        background: var(--btn-primary-bg);
        opacity: 0.9;
    }
    @media (max-width: 560px) {
        .route-error-actions {
            flex-direction: column;
        }
        .route-error-btn {
            width: 100%;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .route-error-btn {
            transition: none;
        }
    }
</style>
