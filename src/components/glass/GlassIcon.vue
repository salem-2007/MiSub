<script setup>
    import { computed } from 'vue';
    import { ICONS } from './icons.js';

    const props = defineProps({
        name: { type: String, required: true },
        size: { type: [Number, String], default: 20 },
        strokeWidth: { type: [Number, String], default: 1.8 },
    });
    const parts = computed(() => ICONS[props.name] || []);
</script>

<template>
    <svg
        :width="size"
        :height="size"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        :stroke-width="strokeWidth"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        <component :is="part.tag" v-for="(part, i) in parts" :key="i" v-bind="part.attrs" />
    </svg>
</template>
