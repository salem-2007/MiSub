<script setup>
    import { onBeforeUnmount, ref, watch } from 'vue';
    import GlassIcon from './GlassIcon.vue';
    import { useI18n } from '../../i18n/index.js';
    import { applyRefraction } from '../../composables/useGlass.js';

    /**
     * 底部抽屉（移动端）/ 居中面板（桌面端可 side 右侧抽屉）。
     * thick 玻璃，Esc 关闭，打开时聚焦面板，关闭后焦点回触发元素由调用方负责。
     */
    const props = defineProps({
        show: { type: Boolean, default: false },
        title: { type: String, default: '' },
        side: { type: String, default: 'bottom', validator: (v) => ['bottom', 'right'].includes(v) },
        wide: { type: Boolean, default: false },
    });
    const emit = defineEmits(['update:show', 'close']);
    const { t } = useI18n();
    const panelRef = ref(null);
    let disposeRefraction = null;

    function close() {
        emit('update:show', false);
        emit('close');
    }
    function onKeydown(event) {
        if (event.key === 'Escape') close();
    }
    watch(
        () => props.show,
        (open) => {
            if (typeof document === 'undefined') return;
            if (open) {
                document.addEventListener('keydown', onKeydown);
                document.body.style.overflow = 'hidden';
                requestAnimationFrame(() => {
                    panelRef.value?.focus();
                    if (panelRef.value) disposeRefraction = applyRefraction(panelRef.value, { blur: 10 });
                });
            } else {
                document.removeEventListener('keydown', onKeydown);
                document.body.style.overflow = '';
                disposeRefraction?.();
                disposeRefraction = null;
            }
        }
    );
    onBeforeUnmount(() => {
        document.removeEventListener('keydown', onKeydown);
        document.body.style.overflow = '';
    });
</script>

<template>
    <Teleport to="body">
        <Transition name="glass-sheet">
            <div v-if="show" class="glass-sheet-root" role="dialog" aria-modal="true" :aria-label="title || undefined">
                <button class="glass-sheet-scrim" :aria-label="t('common.close')" @click="close"></button>
                <div
                    ref="panelRef"
                    tabindex="-1"
                    class="glass-thick glass-specular glass-sheet-panel"
                    :class="[`glass-sheet-panel--${side}`, { 'glass-sheet-panel--wide': wide }]"
                >
                    <div class="glass-sheet-head">
                        <h2 v-if="title" class="glass-sheet-title">{{ title }}</h2>
                        <span v-else></span>
                        <button class="glass-sheet-close" :aria-label="t('common.close')" @click="close">
                            <GlassIcon name="x" :size="18" />
                        </button>
                    </div>
                    <div class="glass-sheet-body">
                        <slot />
                    </div>
                    <div v-if="$slots.footer" class="glass-sheet-foot">
                        <slot name="footer" />
                    </div>
                </div>
            </div>
        </Transition>
    </Teleport>
</template>

<style scoped>
    .glass-sheet-root {
        position: fixed;
        inset: 0;
        z-index: var(--z-sheet);
        display: flex;
        align-items: flex-end;
        justify-content: center;
    }
    .glass-sheet-scrim {
        position: absolute;
        inset: 0;
        background: rgba(10, 10, 14, 0.32);
        border: 0;
        cursor: pointer;
    }
    .glass-sheet-panel {
        position: relative;
        width: min(560px, calc(100vw - 2 * var(--page-gutter)));
        max-height: min(86dvh, 760px);
        margin-bottom: max(env(safe-area-inset-bottom, 0px), var(--chrome-offset));
        border-radius: var(--sheet-radius);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        outline: none;
    }
    .glass-sheet-panel--wide { width: min(880px, calc(100vw - 2 * var(--page-gutter))); }
    .glass-sheet-panel--right {
        width: min(420px, calc(100vw - 2 * var(--page-gutter)));
        /* 高度随内容自适应，上限为视口，避免内容少时整屏空白 */
        height: auto;
        max-height: calc(100dvh - 2 * var(--chrome-offset));
        margin: var(--chrome-offset) var(--chrome-offset) var(--chrome-offset) auto;
        align-self: center;
    }
    .glass-sheet-root:has(.glass-sheet-panel--right) {
        justify-content: flex-end;
        align-items: center;
    }
    .glass-sheet-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: var(--card-pad) var(--card-pad) 8px;
    }
    .glass-sheet-title {
        font-size: var(--sheet-title-size);
        font-weight: 650;
        color: var(--text-1);
        margin: 0;
    }
    .glass-sheet-close {
        width: var(--icon-btn);
        height: var(--icon-btn);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: var(--radius-pill);
        border: 0;
        background: var(--surface-hover);
        color: var(--text-2);
        cursor: pointer;
        flex-shrink: 0;
    }
    .glass-sheet-body {
        flex: 1 1 auto;
        min-height: 0;
        padding: 8px var(--card-pad) var(--card-pad);
        overflow-y: auto;
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
    }
    @media (max-width: 767px) {
        /* 移动端全宽底部抽屉（即使调用方传 right） */
        .glass-sheet-root:has(.glass-sheet-panel--right) { justify-content: center; align-items: flex-end; }
        .glass-sheet-panel--right {
            width: calc(100vw - 2 * var(--page-gutter));
            max-height: min(88dvh, 760px);
            margin: 0 0 max(env(safe-area-inset-bottom, 0px), var(--chrome-offset));
        }
    }
    .glass-sheet-foot {
        padding: var(--card-pad-sm) var(--card-pad) calc(var(--card-pad) + env(safe-area-inset-bottom, 0px));
        border-top: 1px solid var(--border-subtle);
        display: flex;
        gap: var(--gap-actions);
        justify-content: flex-end;
        flex-wrap: wrap;
    }
    .glass-sheet-enter-active { transition: opacity var(--duration-base) var(--ease-out); }
    .glass-sheet-leave-active { transition: opacity var(--duration-fast) var(--ease-out); }
    .glass-sheet-leave-active .glass-sheet-panel { transition-duration: var(--duration-base); }
    .glass-sheet-enter-active .glass-sheet-panel,
    .glass-sheet-leave-active .glass-sheet-panel {
        transition: transform var(--duration-slow) var(--ease-drawer);
    }
    .glass-sheet-enter-from,
    .glass-sheet-leave-to {
        opacity: 0;
    }
    .glass-sheet-enter-from .glass-sheet-panel,
    .glass-sheet-leave-to .glass-sheet-panel {
        transform: translateY(28px) scale(0.98);
    }
    .glass-sheet-enter-from .glass-sheet-panel--right,
    .glass-sheet-leave-to .glass-sheet-panel--right {
        transform: translateX(28px) scale(0.99);
    }
    @media (prefers-reduced-motion: reduce) {
        .glass-sheet-enter-active .glass-sheet-panel,
        .glass-sheet-leave-active .glass-sheet-panel {
            transition: none;
        }
        .glass-sheet-enter-from .glass-sheet-panel,
        .glass-sheet-leave-to .glass-sheet-panel {
            transform: none;
        }
    }
</style>
