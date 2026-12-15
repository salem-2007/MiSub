<script setup>
    import { computed } from 'vue';
    import { useGlass } from '../../composables/useGlass.js';

    /**
     * 功能层玻璃表面。tier: thin（浮动控件）/ regular（栏与面板）/ thick（弹窗抽屉菜单）。
     * refract 仅给顶栏、主按钮、弹窗壳等少数关键元素（Chromium 折射，其余磨砂）。
     * 内容层不要用本组件，用 .surface-card 实底。
     */
    const props = defineProps({
        as: { type: String, default: 'div' },
        tier: { type: String, default: 'regular', validator: (v) => ['thin', 'regular', 'thick'].includes(v) },
        radius: { type: String, default: 'var(--radius-xl)' },
        specular: { type: Boolean, default: true },
        refract: { type: Boolean, default: false },
    });

    const { glassRef, onPointerMove } = useGlass({ refract: props.refract });
    const classes = computed(() => [
        `glass-${props.tier}`,
        props.specular ? 'glass-specular' : '',
    ]);
</script>

<template>
    <component
        :is="as"
        ref="glassRef"
        :class="classes"
        :style="{ borderRadius: radius }"
        @pointermove="specular ? onPointerMove($event) : undefined"
    >
        <slot />
    </component>
</template>
