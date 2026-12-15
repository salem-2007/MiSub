<script setup>
    import { computed } from 'vue';
    import GlassIcon from './GlassIcon.vue';

    /**
     * 胶囊按钮。variant:
     * - primary：近黑/近白实底（每屏至多一个主操作）
     * - glass：thin 玻璃（浮于内容之上的次操作）
     * - ghost：无底，hover 填充
     * - danger：危险操作（软红底）
     * 触控高度 ≥44px，液态按压（scale + 弹簧曲线）。
     */
    const props = defineProps({
        variant: {
            type: String,
            default: 'glass',
            validator: (v) => ['primary', 'glass', 'ghost', 'danger'].includes(v),
        },
        icon: { type: String, default: '' },
        type: { type: String, default: 'button' },
        disabled: { type: Boolean, default: false },
        loading: { type: Boolean, default: false },
        block: { type: Boolean, default: false },
    });

    const classes = computed(() => [
        'glass-button',
        `glass-button--${props.variant}`,
        props.variant === 'glass' ? 'glass-thin glass-specular' : '',
        props.block ? 'glass-button--block' : '',
    ]);
</script>

<template>
    <button :type="type" :class="classes" :disabled="disabled || loading" :aria-busy="loading || undefined">
        <span v-if="loading" class="glass-button__spinner" aria-hidden="true"></span>
        <GlassIcon v-else-if="icon" :name="icon" :size="18" />
        <slot />
    </button>
</template>

<style scoped>
    .glass-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        min-height: var(--control-h);
        padding: 10px var(--control-pad-x);
        border-radius: var(--radius-pill);
        font-size: var(--body-size);
        font-weight: 600;
        line-height: 1.2;
        color: var(--text-1);
        cursor: pointer;
        white-space: nowrap;
        transition: transform var(--duration-base) var(--ease-spring),
            background-color var(--duration-fast) var(--ease-out),
            color var(--duration-fast) var(--ease-out), opacity var(--duration-fast) var(--ease-out);
    }
    @media (hover: hover) and (pointer: fine) {
        .glass-button:hover:not(:disabled) { transform: translateY(-1px); }
    }
    .glass-button:active:not(:disabled) {
        transform: scale(0.97);
    }
    .glass-button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }
    .glass-button--block {
        width: 100%;
    }
    .glass-button--primary {
        background: var(--btn-primary-bg);
        color: var(--btn-primary-text);
        border: 1px solid transparent;
        box-shadow: var(--shadow-md);
    }
    .glass-button--primary:hover:not(:disabled) {
        background: var(--btn-primary-bg-hover);
    }
    .glass-button--ghost {
        background: transparent;
        border: 1px solid transparent;
        color: var(--text-2);
    }
    .glass-button--ghost:hover:not(:disabled) {
        background: var(--surface-hover);
        color: var(--text-1);
    }
    .glass-button--danger {
        background: var(--danger-soft);
        border: 1px solid transparent;
        color: var(--danger);
    }
    .glass-button__spinner {
        width: 16px;
        height: 16px;
        border-radius: 50%;
        border: 2px solid currentColor;
        border-top-color: transparent;
        animation: glass-spin 0.7s linear infinite;
    }
    @keyframes glass-spin {
        to {
            transform: rotate(360deg);
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .glass-button { transition: background-color 120ms linear, color 120ms linear, opacity 120ms linear; }
        .glass-button:hover:not(:disabled),
        .glass-button:active:not(:disabled) { transform: none; }
    }
</style>
