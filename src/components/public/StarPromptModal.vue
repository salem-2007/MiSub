<script setup>
    import Modal from '../forms/Modal.vue';
    import GlassIcon from '../glass/GlassIcon.vue';
    import { useI18n } from '../../i18n/index.js';
    import { GITHUB_REPO_URL } from '../../utils/public-extras.js';

    /**
     * 复制公开订阅成功后的 Star 邀请弹窗。
     * 只有「本次关闭」和去 GitHub 两个按钮，每次复制都弹；后台开关在父组件判定。
     */
    const props = defineProps({
        show: { type: Boolean, default: false },
    });
    const emit = defineEmits(['update:show', 'close']);
    const { t } = useI18n();
    function close() {
        emit('update:show', false);
        emit('close');
    }
    function onModalUpdate(visible) {
        if (!visible) close();
    }
</script>

<template>
    <Modal :show="show" size="sm" @update:show="onModalUpdate">
        <template #title>
            <h3 class="star-title">
                <svg class="star-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                    <path
                        d="M12 3.6l2.5 5.2 5.7.7-4.2 4 1.1 5.6L12 16.4l-5.1 2.7L8 13.5l-4.2-4 5.7-.7z"
                        fill="currentColor"
                    />
                </svg>
                {{ t('shell.public.starPromptTitle') }}
            </h3>
        </template>
        <template #body>
            <p class="star-body">{{ t('shell.public.starPromptBody') }}</p>
        </template>
        <template #footer>
            <button type="button" class="star-btn star-btn--ghost" @click="close">
                {{ t('shell.public.starPromptClose') }}
            </button>
            <a
                class="star-btn star-btn--primary"
                :href="GITHUB_REPO_URL"
                target="_blank"
                rel="noopener noreferrer"
                @click="close"
            >
                <GlassIcon name="github" :size="17" />
                {{ t('shell.public.starPromptGo') }}
            </a>
        </template>
    </Modal>
</template>

<style scoped>
    .star-title {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 17px;
        font-weight: 700;
        color: var(--text-1);
    }
    .star-icon { color: var(--accent); flex-shrink: 0; }
    .star-body {
        font-size: 14px;
        line-height: 1.65;
        color: var(--text-2);
    }
    .star-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        min-height: 44px;
        padding: 0 20px;
        border-radius: 999px;
        font-size: 14px;
        font-weight: 600;
        text-decoration: none;
        cursor: pointer;
        transition: transform var(--duration-fast) var(--ease-out), background-color var(--duration-fast) var(--ease-out);
    }
    .star-btn:active { transform: scale(0.97); }
    .star-btn--ghost {
        border: 1px solid var(--border-subtle);
        background: transparent;
        color: var(--text-2);
    }
    .star-btn--primary {
        border: 1px solid transparent;
        background: var(--accent);
        color: var(--accent-contrast);
    }
    @media (hover: hover) and (pointer: fine) {
        .star-btn--ghost:hover { background: var(--surface-hover); color: var(--text-1); }
        .star-btn--primary:hover { background: var(--accent-hover); }
    }
    @media (prefers-reduced-motion: reduce) {
        .star-btn { transition: none; }
    }
</style>
