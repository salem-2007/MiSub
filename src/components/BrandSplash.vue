<script setup>
    import { onBeforeUnmount, onMounted, ref } from 'vue';
    import { Motion } from 'motion-v';
    import logoUrl from '../assets/logo.svg';

    /**
     * 品牌启动画面（Motion/motion-v 弹簧入场）：应用首次加载时短暂覆盖，
     * 内容在其下照常渲染加载，不阻塞首屏可用性；总时长 ≤1s 自动淡出，
     * 点击/任意键立即跳过；prefers-reduced-motion 时父组件不渲染本组件。
     * 每标签页会话只出现一次（sessionStorage）。
     */
    const emit = defineEmits(['done']);
    const leaving = ref(false);
    let timer = null;
    let exitTimer = null;

    function finish() {
        if (leaving.value) return;
        leaving.value = true;
        clearTimeout(timer);
        exitTimer = setTimeout(() => emit('done'), 180);
    }
    function onKey() {
        finish();
    }
    onMounted(() => {
        timer = setTimeout(finish, 820);
        window.addEventListener('keydown', onKey, { once: true });
    });
    onBeforeUnmount(() => {
        clearTimeout(timer);
        clearTimeout(exitTimer);
        window.removeEventListener('keydown', onKey);
    });
</script>

<template>
    <div
        class="brand-splash"
        :class="{ 'brand-splash--leaving': leaving }"
        role="presentation"
        @click="finish"
    >
        <Motion
            class="brand-splash-inner"
            :initial="{ opacity: 0, scale: 0.95, y: 10 }"
            :animate="{ opacity: 1, scale: 1, y: 0 }"
            :transition="{ type: 'spring', stiffness: 260, damping: 26, mass: 0.9 }"
        >
            <img :src="logoUrl" alt="" width="64" height="64" />
            <span class="brand-splash-word" aria-hidden="true">
                <span v-for="(ch, i) in 'MiSub'" :key="i" :style="{ animationDelay: `${i * 45}ms` }">{{
                    ch
                }}</span>
            </span>
        </Motion>
    </div>
</template>

<style scoped>
    .brand-splash {
        position: fixed;
        inset: 0;
        z-index: var(--z-toast);
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--wallpaper);
        cursor: pointer;
        transition: opacity 180ms var(--ease-out);
    }
    .brand-splash--leaving {
        opacity: 0;
        pointer-events: none;
    }
    .brand-splash-inner {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 16px;
    }
    .brand-splash-inner img {
        border-radius: 16px;
    }
    .brand-splash-word {
        display: inline-flex;
        overflow: hidden;
        font-size: 28px;
        font-weight: 700;
        letter-spacing: -0.03em;
        color: var(--text-1);
    }
    .brand-splash-word span {
        display: inline-block;
        animation: splash-letter 380ms var(--ease-out) both;
    }
    @keyframes splash-letter {
        from {
            transform: translateY(110%);
            opacity: 0;
        }
        to {
            transform: translateY(0);
            opacity: 1;
        }
    }
</style>
