<script setup>
    import { computed } from 'vue';

    /**
     * 遮罩标题入场（借鉴 ReactBits Masked Heading 的手法，自有 Vue+CSS 实现，
     * 不含其 React 代码）：逐词/逐字在 overflow-hidden 行盒内自下揭示，
     * 只动 transform/opacity；prefers-reduced-motion 时直接静态呈现。
     * 屏幕阅读器读 aria-label 全文，分段 span 对其隐藏。
     */
    const props = defineProps({
        text: { type: String, required: true },
        as: { type: String, default: 'h1' },
    });

    const segments = computed(() => {
        const text = props.text || '';
        // 有空格按词分段（保留空格），无空格（中文等）按字分段，上限 24 段防过长
        const parts = /\s/.test(text.trim())
            ? text.split(/(\s+)/).filter(Boolean)
            : [...text];
        return parts.slice(0, 24).map((part, i) => ({
            part,
            space: /^\s+$/.test(part),
            delay: Math.min(i * 38, 300),
        }));
    });
</script>

<template>
    <component :is="as" class="masked-heading" :aria-label="text">
        <span v-for="(seg, i) in segments" :key="i" class="masked-seg" aria-hidden="true">
            <span
                class="masked-inner"
                :style="{ animationDelay: `${seg.delay}ms` }"
                >{{ seg.space ? '\u00a0' : seg.part }}</span
            >
        </span>
    </component>
</template>

<style scoped>
    .masked-seg {
        display: inline-block;
        overflow: hidden;
        vertical-align: bottom;
        /* 给 descender 留呼吸，避免 g/y 被裁 */
        padding-bottom: 0.12em;
        margin-bottom: -0.12em;
    }
    .masked-inner {
        display: inline-block;
        animation: masked-rise 540ms var(--ease-out) both;
        transform-origin: 0 100%;
        will-change: transform, opacity;
    }
    @keyframes masked-rise {
        from {
            transform: translateY(110%) rotate(3deg);
            opacity: 0;
        }
        to {
            transform: translateY(0) rotate(0deg);
            opacity: 1;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .masked-inner {
            animation: none;
        }
    }
</style>
