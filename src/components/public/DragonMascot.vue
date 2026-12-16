<script setup>
    import { computed, onUnmounted, ref, watch } from 'vue';
    import GlassIcon from '../glass/GlassIcon.vue';
    import { useI18n } from '../../i18n/index.js';
    import { hideMascot } from '../../utils/public-extras.js';

    /**
     * GPT 龙娘看板娘：自绘 SVG（龙角/翅膀/尾巴），简洁色黑白灰 + 克制 accent 点缀。
     * 固定右下角，移动端缩小；可关闭并记住（localStorage）。
     * 头顶气泡显示欢迎语 + 访问地区 + 第 N 位访客，几秒后收起，点她可再看。
     * prefers-reduced-motion 时停掉浮动/眨眼/摆尾动画。
     */
    const props = defineProps({
        // /api/public/visit 返回的 data；计数关闭/失败时为 null，只显示欢迎语
        visit: { type: Object, default: null },
    });
    const emit = defineEmits(['close']);
    const { t } = useI18n();

    const bubbleVisible = ref(false);
    let bubbleTimer = null;

    function showBubble(autoHideMs = 9000) {
        bubbleVisible.value = true;
        clearTimeout(bubbleTimer);
        if (autoHideMs > 0) {
            bubbleTimer = setTimeout(() => {
                bubbleVisible.value = false;
            }, autoHideMs);
        }
    }
    function toggleBubble() {
        if (bubbleVisible.value) {
            bubbleVisible.value = false;
            clearTimeout(bubbleTimer);
        } else {
            showBubble();
        }
    }
    function close() {
        hideMascot();
        emit('close');
    }

    // 进入页面先打招呼；计数结果回来后再刷新气泡内容并重新计时
    showBubble();
    watch(
        () => props.visit,
        (visit) => {
            if (visit) showBubble();
        }
    );
    onUnmounted(() => clearTimeout(bubbleTimer));

    const regionLabel = computed(() => props.visit?.region?.label || '');
    const visitorNo = computed(() => props.visit?.visitorNo || null);
    const uvToday = computed(() => props.visit?.uvToday ?? null);
</script>

<template>
    <div class="dragon-mascot">
        <Transition name="mascot-bubble">
            <div v-if="bubbleVisible" class="mascot-bubble glass-regular glass-specular" role="status">
                <p class="mascot-bubble-title">{{ t('shell.public.mascotWelcome') }}</p>
                <p v-if="regionLabel">
                    {{ t('shell.public.mascotFrom', { region: regionLabel }) }}
                </p>
                <p v-if="visitorNo">
                    {{
                        t('shell.public.mascotVisitor', {
                            count: visitorNo,
                            today: uvToday ?? visitorNo,
                        })
                    }}
                </p>
            </div>
        </Transition>

        <button
            type="button"
            class="mascot-close"
            :aria-label="t('shell.public.mascotClose')"
            :title="t('shell.public.mascotClose')"
            @click="close"
        >
            <GlassIcon name="x" :size="13" />
        </button>

        <button
            type="button"
            class="mascot-body"
            :aria-label="t('shell.public.mascotToggle')"
            :aria-expanded="bubbleVisible"
            @click="toggleBubble"
        >
            <!-- 自绘龙娘：龙角、翅膀、尾巴；黑白灰 + accent 点缀 -->
            <svg viewBox="0 0 160 184" role="img" aria-hidden="true" focusable="false">
                <!-- 尾巴 -->
                <g class="mascot-tail">
                    <path
                        d="M104 148c22 4 34-6 36-24 1-10-4-18-12-22"
                        fill="none"
                        stroke="var(--mascot-ink)"
                        stroke-width="7"
                        stroke-linecap="round"
                    />
                    <path d="M128 92l14 4-10 12-8-9z" fill="var(--accent)" />
                </g>
                <!-- 翅膀 -->
                <path
                    d="M46 104C30 96 20 82 22 66c10 4 16 4 22-2 0 12 4 20 10 26z"
                    fill="var(--mascot-wing)"
                    stroke="var(--mascot-ink)"
                    stroke-width="3"
                    stroke-linejoin="round"
                />
                <path
                    d="M114 104c16-8 26-22 24-38-10 4-16 4-22-2 0 12-4 20-10 26z"
                    fill="var(--mascot-wing)"
                    stroke="var(--mascot-ink)"
                    stroke-width="3"
                    stroke-linejoin="round"
                />
                <!-- 腿与鞋 -->
                <path d="M66 156v14M94 156v14" stroke="var(--mascot-ink)" stroke-width="7" stroke-linecap="round" />
                <ellipse cx="63" cy="174" rx="10" ry="5" fill="var(--mascot-ink)" />
                <ellipse cx="97" cy="174" rx="10" ry="5" fill="var(--mascot-ink)" />
                <!-- 裙子/身体 -->
                <path
                    d="M58 102h44l10 54c-20 7-44 7-64 0z"
                    fill="var(--mascot-dress)"
                    stroke="var(--mascot-ink)"
                    stroke-width="3"
                    stroke-linejoin="round"
                />
                <path
                    d="M66 124c5 5 9 5 14 0 5 5 9 5 14 0M70 138c4 4 7 4 10 0 3 4 6 4 10 0"
                    fill="none"
                    stroke="var(--mascot-line)"
                    stroke-width="2.5"
                    stroke-linecap="round"
                />
                <!-- 手臂 -->
                <path
                    d="M58 108c-10 4-15 12-15 22M102 108c10-2 16-9 18-19"
                    fill="none"
                    stroke="var(--mascot-ink)"
                    stroke-width="6"
                    stroke-linecap="round"
                />
                <!-- 龙角 -->
                <path
                    d="M52 40C42 30 40 16 46 6c8 8 13 16 15 26z"
                    fill="var(--accent)"
                    stroke="var(--mascot-ink)"
                    stroke-width="3"
                    stroke-linejoin="round"
                />
                <path
                    d="M108 40c10-10 12-24 6-34-8 8-13 16-15 26z"
                    fill="var(--accent)"
                    stroke="var(--mascot-ink)"
                    stroke-width="3"
                    stroke-linejoin="round"
                />
                <!-- 头发（波波头） -->
                <path
                    d="M80 24c-26 0-40 18-40 42 0 16 5 30 12 38l8-14c-3-8-4-16-3-24 7 6 15 9 23 9s16-3 23-9c1 8 0 16-3 24l8 14c7-8 12-22 12-38 0-24-14-42-40-42z"
                    fill="var(--mascot-hair)"
                    stroke="var(--mascot-ink)"
                    stroke-width="3"
                    stroke-linejoin="round"
                />
                <!-- 脸 -->
                <ellipse cx="80" cy="72" rx="25" ry="23" fill="var(--mascot-skin)" />
                <!-- 星星发夹 -->
                <path
                    d="M104 48l2.2 4.6 5 .6-3.7 3.5 1 5-4.5-2.5-4.5 2.5 1-5-3.7-3.5 5-.6z"
                    fill="var(--accent)"
                />
                <!-- 眼睛 -->
                <g class="mascot-eyes">
                    <ellipse cx="69" cy="72" rx="3.4" ry="5" fill="var(--mascot-ink)" />
                    <ellipse cx="91" cy="72" rx="3.4" ry="5" fill="var(--mascot-ink)" />
                    <circle cx="70.4" cy="70" r="1.2" fill="#fff" />
                    <circle cx="92.4" cy="70" r="1.2" fill="#fff" />
                </g>
                <!-- 腮红与嘴 -->
                <ellipse cx="60" cy="81" rx="5" ry="2.8" fill="var(--accent-soft)" />
                <ellipse cx="100" cy="81" rx="5" ry="2.8" fill="var(--accent-soft)" />
                <path
                    d="M76 82c2.5 2.6 5.5 2.6 8 0"
                    fill="none"
                    stroke="var(--mascot-ink)"
                    stroke-width="2.4"
                    stroke-linecap="round"
                />
                <!-- 领口 -->
                <path d="M68 102l12 10 12-10-4 12H72z" fill="var(--surface-1)" stroke="var(--mascot-ink)" stroke-width="2.5" stroke-linejoin="round" />
            </svg>
        </button>
    </div>
</template>

<style scoped>
    .dragon-mascot {
        --mascot-ink: #2b2b33;
        --mascot-hair: #ececf0;
        --mascot-skin: #ffffff;
        --mascot-dress: #d9dde3;
        --mascot-wing: #c3cad4;
        --mascot-line: #9aa3b1;
        position: fixed;
        right: max(14px, env(safe-area-inset-right, 0px));
        bottom: max(14px, env(safe-area-inset-bottom, 0px));
        z-index: 60;
        width: 116px;
        pointer-events: none;
    }
    /* 明暗主题同一形象：白龙娘在深色背景上对比足够，不随主题变色 */
    .mascot-body {
        display: block;
        width: 100%;
        padding: 0;
        border: 0;
        background: transparent;
        cursor: pointer;
        pointer-events: auto;
        filter: drop-shadow(0 10px 18px rgba(0, 0, 0, 0.22));
        animation: mascot-bob 3.6s ease-in-out infinite;
        -webkit-tap-highlight-color: transparent;
    }
    .mascot-body svg { display: block; width: 100%; height: auto; }
    .mascot-body:active { transform: scale(0.97); }
    .mascot-tail {
        transform-origin: 104px 148px;
        animation: mascot-tail 3.6s ease-in-out infinite;
    }
    .mascot-eyes {
        transform-origin: 80px 72px;
        animation: mascot-blink 4.8s ease-in-out infinite;
    }
    @keyframes mascot-bob {
        0%, 100% { transform: translateY(0); }
        50% { transform: translateY(-5px); }
    }
    @keyframes mascot-tail {
        0%, 100% { transform: rotate(0deg); }
        50% { transform: rotate(5deg); }
    }
    @keyframes mascot-blink {
        0%, 92%, 100% { transform: scaleY(1); }
        95% { transform: scaleY(0.12); }
    }
    .mascot-close {
        position: absolute;
        top: -6px;
        right: -6px;
        z-index: 2;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: 1px solid var(--border-subtle);
        border-radius: 999px;
        background: var(--surface-1);
        color: var(--text-2);
        cursor: pointer;
        pointer-events: auto;
        box-shadow: var(--shadow-md);
    }
    .mascot-bubble {
        position: absolute;
        right: 6px;
        bottom: calc(100% + 12px);
        width: min(248px, calc(100vw - 40px));
        padding: 12px 14px;
        border-radius: 16px;
        border-bottom-right-radius: 4px;
        color: var(--text-2);
        font-size: 13px;
        line-height: 1.55;
        pointer-events: auto;
    }
    .mascot-bubble p { margin: 0; }
    .mascot-bubble p + p { margin-top: 3px; }
    .mascot-bubble-title {
        font-size: 14px;
        font-weight: 700;
        color: var(--text-1);
    }
    .mascot-bubble-enter-active,
    .mascot-bubble-leave-active {
        transition: opacity var(--duration-base) var(--ease-out), transform var(--duration-base) var(--ease-out);
    }
    .mascot-bubble-enter-from,
    .mascot-bubble-leave-to {
        opacity: 0;
        transform: translateY(6px) scale(0.97);
    }
    @media (max-width: 640px) {
        .dragon-mascot { width: 84px; right: 10px; bottom: max(10px, env(safe-area-inset-bottom, 0px)); }
        .mascot-bubble { width: min(220px, calc(100vw - 32px)); font-size: 12.5px; }
        .mascot-close { width: 26px; height: 26px; }
    }
    @media (prefers-reduced-motion: reduce) {
        .mascot-body,
        .mascot-tail,
        .mascot-eyes { animation: none; }
        .mascot-bubble-enter-active,
        .mascot-bubble-leave-active { transition: none; }
    }
</style>
