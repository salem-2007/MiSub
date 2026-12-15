<script setup>
    import { onBeforeUnmount, onMounted, shallowRef } from 'vue';
    import { claimWebglSurface, releaseWebglSurface } from '../../composables/webglBudget.js';

    /**
     * LiquidGlass-Vue 试点包装（@thegw/liquidglass-vue 0.5.3，MIT，
     * © TuDouPn，上游 Liquid Glass UI © Bilal Abdullah Gürşen，见
     * docs/LIQUIDGLASS-EVALUATION.md）。
     *
     * 仅当全部满足时才 dynamic import 引擎并渲染 GlassCard live：
     * 桌面宽度 ≥768、无 prefers-reduced-motion / prefers-reduced-transparency、
     * WebGL2 可用、非省流量模式；且与流体流量卡合计同屏至多 2 个 WebGL 表面（共享预算，
     * 先挂载者得，后来者走 fallback）。其余情况渲染现有玻璃 fallback，
     * slot 内容与布局不变。引擎 JS/CSS 均懒加载分包，不进首屏主包。
     */
    defineProps({
        as: { type: String, default: 'div' },
        fallbackClass: { type: String, default: 'glass-regular' },
        ariaLabel: { type: String, default: undefined },
    });


    const LiveCard = shallowRef(null);
    let claimed = false;

    function eligible() {
        if (typeof window === 'undefined') return false;
        if (!window.matchMedia('(min-width: 768px)').matches) return false;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
        if (window.matchMedia('(prefers-reduced-transparency: reduce)').matches) return false;
        if (navigator.connection?.saveData) return false;
        try {
            const canvas = document.createElement('canvas');
            if (!canvas.getContext('webgl2')) return false;
        } catch {
            return false;
        }
        return true;
    }

    onMounted(async () => {
        if (!eligible() || !claimWebglSurface()) return;
        claimed = true;
        try {
            const [mod] = await Promise.all([
                import('@thegw/liquidglass-vue'),
                import('@thegw/liquidglass-vue/style.css'),
            ]);
            if (mod?.GlassCard) LiveCard.value = mod.GlassCard;
            else throw new Error('GlassCard missing');
        } catch {
            // 加载失败静默回落到现有玻璃，不影响内容可用性
            LiveCard.value = null;
            releaseWebglSurface();
            claimed = false;
        }
    });

    onBeforeUnmount(() => {
        if (claimed) releaseWebglSurface();
    });
</script>

<template>
    <component
        :is="LiveCard"
        v-if="LiveCard"
        live
        class="live-glass-card"
        :aria-label="ariaLabel"
    >
        <slot />
    </component>
    <component :is="as" v-else :class="fallbackClass" :aria-label="ariaLabel">
        <slot />
    </component>
</template>

<style scoped>
    .live-glass-card {
        border-radius: inherit;
    }
</style>
