<script setup>
    import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
    import { claimWebglSurface, releaseWebglSurface } from '../../composables/webglBudget.js';
    import { useI18n } from '../../i18n/index.js';
    import GlassIcon from './GlassIcon.vue';

    /**
     * 流体玻璃流量卡：液面高度 = 剩余流量比例，波面缓慢起伏。
     * 手法借鉴 fluidglass-ui（github.com/csuyincs-creator/fluidglass-ui，
     * Apache License 2.0）的分层思路（玻璃底+透明 canvas+内容遮罩+噪点+
     * 边缘高光、流体不满铺）；未复制其代码/shader，本实现为自有代码。
     * 中性色 A #dfe3e6 / B #9aa3ab / C #2a2f33，intensity≈0.65、speed≈0.4，
     * 见 docs/FLUIDGLASS.md。
     *
     * 降级：移动端（<768）、prefers-reduced-motion/transparency、无 WebGL、
     * 省流量或同屏 WebGL 预算（与 LiquidGlass 合计 ≤2）已满时，渲染静态
     * CSS 填充；数字始终在 scrim 之上，保证 WCAG AA 可读。
     */
    const props = defineProps({
        label: { type: String, required: true },
        valueText: { type: String, required: true },
        hint: { type: String, default: '' },
        used: { type: Number, default: 0 },
        total: { type: Number, default: 0 },
        icon: { type: String, default: 'database' },
    });
    const { t } = useI18n();

    const ratio = computed(() => {
        if (!props.total) return 0;
        return Math.min(1, Math.max(0, 1 - props.used / props.total));
    });
    const percent = computed(() => Math.round(ratio.value * 100));
    const tone = computed(() =>
        ratio.value <= 0.1 ? 'danger' : ratio.value <= 0.25 ? 'warning' : 'normal'
    );

    const root = ref(null);
    const canvas = ref(null);
    const live = ref(false);
    let claimed = false;
    let raf = 0;
    let gl = null;
    let program = null;
    let uniforms = {};
    let start = 0;
    let visible = true;
    let observer = null;
    let resizeObserver = null;

    const VERT = `attribute vec2 p; varying vec2 v; void main(){ v=p*0.5+0.5; gl_Position=vec4(p,0.,1.); }`;
    const FRAG = `
        precision mediump float;
        varying vec2 v;
        uniform float uTime; uniform float uLevel; uniform vec3 uColor; uniform float uAlpha;
        void main(){
            float wave = sin(v.x*9.0 + uTime*0.36)*0.012 + sin(v.x*17.0 - uTime*0.24)*0.007;
            float surface = uLevel + wave;
            float body = smoothstep(surface+0.004, surface-0.004, v.y);
            float crest = smoothstep(0.012, 0.0, abs(v.y-surface)) * 0.16;
            float depth = mix(0.8, 1.0, 1.0 - v.y);
            // 流体不满铺：左侧 30-40% 内容保护区 alpha 低，右侧双 plume 色团
            float side = mix(0.38, 0.82, smoothstep(0.32, 0.92, v.x));
            vec2 p1 = (v - vec2(0.78, 0.30 + 0.05*sin(uTime*0.21))) * vec2(1.6, 2.6);
            vec2 p2 = (v - vec2(0.58, 0.16 + 0.04*cos(uTime*0.17))) * vec2(2.0, 3.2);
            float plume = exp(-dot(p1, p1)) * 0.14 + exp(-dot(p2, p2)) * 0.09;
            float a = (body * depth + crest + body * plume) * uAlpha * side;
            gl_FragColor = vec4(uColor, a);
        }`;

    function compile(type, src) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        return gl.getShaderParameter(sh, gl.COMPILE_STATUS) ? sh : null;
    }

    function eligible() {
        if (typeof window === 'undefined') return false;
        if (!window.matchMedia('(min-width: 768px)').matches) return false;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
        if (window.matchMedia('(prefers-reduced-transparency: reduce)').matches) return false;
        if (navigator.connection?.saveData) return false;
        return true;
    }

    function resize() {
        if (!gl || !canvas.value || !root.value) return;
        const rect = root.value.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        canvas.value.width = Math.max(1, Math.round(rect.width * dpr));
        canvas.value.height = Math.max(1, Math.round(rect.height * dpr));
        gl.viewport(0, 0, canvas.value.width, canvas.value.height);
    }

    function frame(now) {
        if (!gl || !visible || document.hidden) {
            raf = requestAnimationFrame(frame);
            return;
        }
        const dark = document.documentElement.classList.contains('dark');
        // 中性 A #dfe3e6 / B #9aa3ab / C #2a2f33 之间按明暗取样；状态色克制
        const colors = {
            normal: dark ? [0.6, 0.64, 0.67] : [0.16, 0.18, 0.2],
            warning: dark ? [0.85, 0.67, 0.33] : [0.59, 0.4, 0.06],
            danger: dark ? [0.88, 0.48, 0.45] : [0.7, 0.22, 0.18],
        };
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uniforms.time, (now - start) / 1000);
        gl.uniform1f(uniforms.level, ratio.value);
        gl.uniform3fv(uniforms.color, colors[tone.value]);
        gl.uniform1f(uniforms.alpha, dark ? 0.26 : 0.3); // 克制融入邻卡实底材质，不整卡发亮
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        raf = requestAnimationFrame(frame);
    }

    onMounted(() => {
        if (!eligible() || !claimWebglSurface()) return;
        claimed = true;
        try {
            gl = canvas.value.getContext('webgl', {
                alpha: true,
                premultipliedAlpha: false,
                antialias: false,
            });
            if (!gl) throw new Error('no webgl');
            const vs = compile(gl.VERTEX_SHADER, VERT);
            const fs = compile(gl.FRAGMENT_SHADER, FRAG);
            if (!vs || !fs) throw new Error('shader');
            program = gl.createProgram();
            gl.attachShader(program, vs);
            gl.attachShader(program, fs);
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('link');
            gl.useProgram(program);
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(
                gl.ARRAY_BUFFER,
                new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
                gl.STATIC_DRAW
            );
            const loc = gl.getAttribLocation(program, 'p');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
            uniforms = {
                time: gl.getUniformLocation(program, 'uTime'),
                level: gl.getUniformLocation(program, 'uLevel'),
                color: gl.getUniformLocation(program, 'uColor'),
                alpha: gl.getUniformLocation(program, 'uAlpha'),
            };
            live.value = true;
            start = performance.now();
            resize();
            resizeObserver = new ResizeObserver(resize);
            resizeObserver.observe(root.value);
            observer = new IntersectionObserver(
                (entries) => {
                    visible = entries[0]?.isIntersecting !== false;
                },
                { threshold: 0.05 }
            );
            observer.observe(root.value);
            raf = requestAnimationFrame(frame);
        } catch {
            live.value = false;
            releaseWebglSurface();
            claimed = false;
        }
    });

    watch(ratio, () => {
        /* live 模式下一帧自动读取新 ratio；静态模式由 CSS 高度过渡 */
    });

    onBeforeUnmount(() => {
        cancelAnimationFrame(raf);
        observer?.disconnect();
        resizeObserver?.disconnect();
        if (claimed) releaseWebglSurface();
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
    });
</script>

<template>
    <div ref="root" class="fluid-traffic" :class="`fluid-traffic--${tone}`">
        <canvas v-show="live" ref="canvas" class="fluid-traffic-canvas" aria-hidden="true"></canvas>
        <div
            v-if="!live"
            class="fluid-traffic-fill"
            :style="{ height: `${percent}%` }"
            aria-hidden="true"
        ></div>
        <div class="fluid-traffic-noise" aria-hidden="true"></div>
        <div class="fluid-traffic-scrim" aria-hidden="true"></div>
        <div class="fluid-traffic-content">
            <span class="fluid-traffic-icon"><GlassIcon :name="icon" :size="19" /></span>
            <span class="fluid-traffic-label">{{ label }}</span>
            <span class="fluid-traffic-value">{{ valueText }}</span>
            <span class="fluid-traffic-meta">
                <span v-if="total">{{ t('shell.core.trafficRemaining', { percent }) }}</span>
                <span v-if="hint">{{ hint }}</span>
            </span>
        </div>
    </div>
</template>

<style scoped>
    .fluid-traffic {
        position: relative;
        overflow: hidden;
        /* 与邻近指标卡完全同几何/材质：同高、同圆角、实底、无阴影。
           不用 height:100%：在抽屉等不定高容器里会撑满整屏挤走其余内容；
           网格等高靠 grid stretch。 */
        min-height: 144px;
        border-radius: var(--card-radius);
        border: 1px solid var(--border-subtle);
        background: var(--surface-1);
        isolation: isolate;
    }
    .fluid-traffic-canvas {
        transform: scale(1.035);
        filter: blur(1.2px);
    }
    .fluid-traffic-canvas,
    .fluid-traffic-fill,
    .fluid-traffic-noise,
    .fluid-traffic-scrim {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
    }
    .fluid-traffic-fill {
        top: auto;
        /* 静态填充同分层：左浅右深色团 + 液面高光线 */
        background:
            linear-gradient(90deg, rgba(154, 163, 171, 0.08), rgba(42, 47, 51, 0.16)),
            linear-gradient(180deg, rgba(223, 227, 230, 0.12), transparent);
        border-top: 1px solid rgba(42, 47, 51, 0.28);
        transition: height var(--duration-slow) var(--ease-out);
    }
    html.dark .fluid-traffic-fill {
        background:
            linear-gradient(90deg, rgba(154, 163, 171, 0.06), rgba(223, 227, 230, 0.13)),
            linear-gradient(180deg, rgba(223, 227, 230, 0.08), transparent);
        border-top-color: rgba(223, 227, 230, 0.28);
    }
    .fluid-traffic-noise {
        opacity: 0.035;
        background-image: radial-gradient(rgba(16, 16, 20, 0.9) 0.5px, transparent 0.6px);
        background-size: 3px 3px;
        mix-blend-mode: overlay;
    }
    .fluid-traffic::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: inherit;
        pointer-events: none;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18);
    }
    html.dark .fluid-traffic::after {
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    }
    .fluid-traffic--warning .fluid-traffic-fill {
        background: linear-gradient(180deg, rgba(180, 124, 18, 0.2), rgba(180, 124, 18, 0.12));
        border-top-color: rgba(180, 124, 18, 0.5);
    }
    .fluid-traffic--danger .fluid-traffic-fill {
        background: linear-gradient(180deg, rgba(179, 55, 47, 0.2), rgba(179, 55, 47, 0.12));
        border-top-color: rgba(179, 55, 47, 0.5);
    }
    /* 数字可读 scrim：顶部实色渐隐，白底不塌灰、液面再高文字仍 AA */
    .fluid-traffic-scrim {
        background: linear-gradient(180deg, var(--surface-1) 0%, transparent 62%);
        opacity: 0.55;
    }
    .fluid-traffic-content {
        position: relative;
        z-index: 1;
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: var(--card-pad);
        color: var(--text-1);
    }
    .fluid-traffic-icon {
        width: 38px;
        height: 38px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: var(--radius-pill);
        background: var(--surface-hover);
        color: var(--text-2);
        margin-bottom: 8px;
    }
    .fluid-traffic-label {
        font-size: var(--caption-size);
        color: var(--text-3);
    }
    .fluid-traffic-value {
        font-size: 26px;
        font-weight: 700;
        letter-spacing: -0.02em;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .fluid-traffic-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 12px;
        font-size: var(--micro-size);
        color: var(--text-3);
    }
    @media (prefers-reduced-transparency: reduce) {
        .fluid-traffic-fill { opacity: 0.5; }
        .fluid-traffic-scrim { opacity: 0.9; }
    }
</style>
