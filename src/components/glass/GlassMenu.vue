<script setup>
    import { onBeforeUnmount, ref, watch } from 'vue';
    import GlassIcon from './GlassIcon.vue';

    /**
     * 玻璃菜单：触发器插槽 + 菜单项数组。
     * items: [{ id, label, icon?, danger?, disabled? } | { divider: true }]
     * 键盘：Esc 关闭，上下键移动，Enter 选择。点击外部关闭。
     */
    const props = defineProps({
        items: { type: Array, default: () => [] },
        align: { type: String, default: 'end', validator: (v) => ['start', 'end'].includes(v) },
        label: { type: String, default: '' },
    });
    const emit = defineEmits(['select']);
    const open = ref(false);
    const rootRef = ref(null);
    const activeIndex = ref(-1);

    const selectable = () =>
        props.items.map((item, i) => ({ item, i })).filter(({ item }) => !item.divider && !item.disabled);

    function toggle() {
        open.value = !open.value;
        activeIndex.value = open.value ? (selectable()[0]?.i ?? -1) : -1;
    }
    function close() {
        open.value = false;
        activeIndex.value = -1;
    }
    function choose(item) {
        if (item.divider || item.disabled) return;
        close();
        emit('select', item);
    }
    function onDocumentPointer(event) {
        if (open.value && rootRef.value && !rootRef.value.contains(event.target)) close();
    }
    function onKeydown(event) {
        if (!open.value) return;
        const list = selectable();
        const pos = list.findIndex(({ i }) => i === activeIndex.value);
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
        } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            activeIndex.value = list[Math.min(pos + 1, list.length - 1)]?.i ?? -1;
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            activeIndex.value = list[Math.max(pos - 1, 0)]?.i ?? -1;
        } else if (event.key === 'Enter' && activeIndex.value >= 0) {
            event.preventDefault();
            choose(props.items[activeIndex.value]);
        }
    }
    watch(open, (value) => {
        if (typeof document === 'undefined') return;
        if (value) document.addEventListener('pointerdown', onDocumentPointer);
        else document.removeEventListener('pointerdown', onDocumentPointer);
    });
    onBeforeUnmount(() => document.removeEventListener('pointerdown', onDocumentPointer));
</script>

<template>
    <div ref="rootRef" class="glass-menu" @keydown="onKeydown">
        <button
            type="button"
            class="glass-menu-trigger"
            :aria-haspopup="true"
            :aria-expanded="open"
            :aria-label="label || undefined"
            :title="label || undefined"
            @click="toggle"
        >
            <slot name="trigger">
                <GlassIcon name="more" :size="20" />
            </slot>
        </button>
        <Transition name="glass-menu-pop">
            <div
                v-if="open"
                class="glass-thick glass-menu-panel"
                :class="`glass-menu-panel--${align}`"
                role="menu"
            >
                <template v-for="(item, i) in items" :key="item.id || i">
                    <div v-if="item.divider" class="glass-menu-divider" role="separator"></div>
                    <button
                        v-else
                        type="button"
                        role="menuitem"
                        class="glass-menu-item"
                        :class="{
                            'glass-menu-item--active': i === activeIndex,
                            'glass-menu-item--danger': item.danger,
                        }"
                        :disabled="item.disabled"
                        @mouseenter="activeIndex = i"
                        @click="choose(item)"
                    >
                        <GlassIcon v-if="item.icon" :name="item.icon" :size="17" />
                        <span>{{ item.label }}</span>
                        <GlassIcon v-if="item.checked" name="check" :size="16" class="glass-menu-check" />
                    </button>
                </template>
            </div>
        </Transition>
    </div>
</template>

<style scoped>
    .glass-menu {
        position: relative;
        display: inline-flex;
    }
    .glass-menu-trigger {
        min-width: var(--icon-btn);
        min-height: var(--control-h);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 8px 10px;
        border-radius: var(--radius-pill);
        border: 0;
        background: transparent;
        color: var(--text-2);
        cursor: pointer;
        transition: background-color var(--duration-fast) var(--ease-out),
            color var(--duration-fast) var(--ease-out), transform var(--duration-base) var(--ease-spring);
    }
    .glass-menu-trigger:hover {
        background: var(--surface-hover);
        color: var(--text-1);
    }
    .glass-menu-trigger:active {
        transform: scale(0.96);
    }
    .glass-menu-panel {
        position: absolute;
        top: calc(100% + 8px);
        min-width: 208px;
        max-width: min(300px, calc(100vw - 24px));
        padding: 6px;
        border-radius: var(--inner-radius);
        z-index: var(--z-popover);
    }
    .glass-menu-panel--end {
        right: 0;
    }
    .glass-menu-panel--start {
        left: 0;
    }
    .glass-menu-item {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        min-height: var(--control-h);
        padding: 10px 12px;
        border: 0;
        border-radius: calc(var(--inner-radius) - 6px);
        background: transparent;
        color: var(--text-1);
        font-size: var(--body-size);
        text-align: left;
        cursor: pointer;
    }
    .glass-menu-item--active:not(:disabled) {
        background: var(--surface-hover);
    }
    .glass-menu-item--danger {
        color: var(--danger);
    }
    .glass-menu-item:disabled {
        opacity: 0.45;
        cursor: not-allowed;
    }
    .glass-menu-check {
        margin-left: auto;
        color: var(--accent);
    }
    .glass-menu-divider {
        height: 1px;
        margin: 6px 10px;
        background: var(--border-subtle);
    }
    .glass-menu-pop-enter-active,
    .glass-menu-pop-leave-active {
        transition: opacity var(--duration-fast) var(--ease-out),
            transform var(--duration-base) var(--ease-spring);
        transform-origin: top center;
    }
    .glass-menu-pop-enter-from,
    .glass-menu-pop-leave-to {
        opacity: 0;
        transform: scale(0.96) translateY(-4px);
    }
    @media (prefers-reduced-motion: reduce) {
        .glass-menu-pop-enter-active,
        .glass-menu-pop-leave-active {
            transition: none;
        }
        .glass-menu-pop-enter-from,
        .glass-menu-pop-leave-to {
            transform: none;
        }
    }
</style>
