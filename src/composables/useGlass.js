import { onBeforeUnmount, onMounted, ref } from 'vue';

/**
 * Liquid Glass 增强层（材质本体在 styles/glass.css）。
 *
 * - 指针镜面高光：桌面 hover 时把指针位置写进 --glass-mx/--glass-my，
 *   .glass-specular::after 据此渲染高光。触屏不启用。
 * - SVG 折射：仅 Chromium（UA + 特性双门控，Firefox 的 @supports 会误报），
 *   且只应挂在少数关键元素（顶栏、主按钮、弹窗壳）。位移图按元素尺寸与
 *   圆角在 canvas 上生成：边缘位移最强、中心近乎为零（lensing）。
 *   Safari/Firefox 自动停留在 blur/saturate 磨砂；无 backdrop-filter 时
 *   CSS 层已降级为实色。prefers-reduced-transparency/contrast 时不折射。
 */

let filterSeq = 0;

export function supportsRefraction() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const isChromium = /Chrome|Chromium|Edg|OPR|Brave/.test(ua) && !/Firefox|FxiOS/.test(ua);
    if (!isChromium) return false;
    if (!window.CSS?.supports?.('backdrop-filter', 'blur(1px)')) return false;
    if (window.matchMedia?.('(prefers-reduced-transparency: reduce)').matches) return false;
    if (window.matchMedia?.('(prefers-contrast: more)').matches) return false;
    return true;
}

/**
 * 生成边缘位移图 data URL。R 通道编码 x 位移、G 通道编码 y 位移，
 * 中性值 128。bezel 宽度内位移从边缘最大值平滑衰减到 0。
 */
function buildDisplacementMap(width, height, radius, bezel = 14, maxShift = 22) {
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const image = ctx.createImageData(w, h);
    const data = image.data;
    const r = Math.min(radius, w / 2, h / 2);

    // 到圆角矩形边界的有符号距离（负=内部）
    const sdRoundRect = (x, y) => {
        const qx = Math.abs(x - w / 2) - (w / 2 - r);
        const qy = Math.abs(y - h / 2) - (h / 2 - r);
        const ax = Math.max(qx, 0);
        const ay = Math.max(qy, 0);
        return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
    };

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const d = sdRoundRect(x + 0.5, y + 0.5);
            let shiftX = 0;
            let shiftY = 0;
            if (d < 0 && d > -bezel) {
                // squircle-ish 衰减：边缘最强，向内平滑归零
                const t = 1 + d / bezel; // 1 在边缘，0 在 bezel 内界
                const strength = Math.pow(t, 1.6) * maxShift;
                // 法线方向 ≈ 距离场梯度（数值微分）
                const e = 1;
                const gx = sdRoundRect(x + e, y) - sdRoundRect(x - e, y);
                const gy = sdRoundRect(x, y + e) - sdRoundRect(x, y - e);
                const len = Math.hypot(gx, gy) || 1;
                shiftX = (-gx / len) * strength;
                shiftY = (-gy / len) * strength;
            }
            data[i] = Math.max(0, Math.min(255, 128 + shiftX * 4));
            data[i + 1] = Math.max(0, Math.min(255, 128 + shiftY * 4));
            data[i + 2] = 128;
            data[i + 3] = 255;
        }
    }
    ctx.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
}

function ensureSvgHost() {
    let host = document.getElementById('misub-glass-filters');
    if (!host) {
        host = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        host.setAttribute('id', 'misub-glass-filters');
        host.setAttribute('aria-hidden', 'true');
        host.setAttribute('width', '0');
        host.setAttribute('height', '0');
        host.style.position = 'absolute';
        host.style.pointerEvents = 'none';
        document.body.appendChild(host);
    }
    return host;
}

/**
 * 给元素挂折射。返回卸载函数；不支持时返回空函数（保持磨砂）。
 * resize 时防抖重生成位移图。
 */
export function applyRefraction(el, { blur = 6, saturate = 170 } = {}) {
    if (!el || !supportsRefraction()) return () => {};
    const id = `misub-glass-${++filterSeq}`;
    const host = ensureSvgHost();
    const filter = document.createElementNS('http://www.w3.org/2000/svg', 'filter');
    filter.setAttribute('id', id);
    filter.setAttribute('x', '0%');
    filter.setAttribute('y', '0%');
    filter.setAttribute('width', '100%');
    filter.setAttribute('height', '100%');
    filter.setAttribute('color-interpolation-filters', 'sRGB');
    const feImage = document.createElementNS('http://www.w3.org/2000/svg', 'feImage');
    feImage.setAttribute('result', 'map');
    feImage.setAttribute('preserveAspectRatio', 'none');
    const feDisp = document.createElementNS('http://www.w3.org/2000/svg', 'feDisplacementMap');
    feDisp.setAttribute('in', 'SourceGraphic');
    feDisp.setAttribute('in2', 'map');
    feDisp.setAttribute('scale', '28');
    feDisp.setAttribute('xChannelSelector', 'R');
    feDisp.setAttribute('yChannelSelector', 'G');
    filter.append(feImage, feDisp);
    host.appendChild(filter);

    let timer = null;
    const render = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) return;
        const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 20;
        const map = buildDisplacementMap(rect.width, rect.height, radius);
        if (!map) return;
        feImage.setAttribute('href', map);
        feImage.setAttribute('width', String(Math.round(rect.width)));
        feImage.setAttribute('height', String(Math.round(rect.height)));
        el.style.backdropFilter = `url(#${id}) blur(${blur}px) saturate(${saturate}%)`;
        el.style.webkitBackdropFilter = el.style.backdropFilter;
    };
    render();

    const observer =
        typeof ResizeObserver !== 'undefined'
            ? new ResizeObserver(() => {
                  clearTimeout(timer);
                  timer = setTimeout(render, 160);
              })
            : null;
    observer?.observe(el);

    return () => {
        clearTimeout(timer);
        observer?.disconnect();
        filter.remove();
        el.style.backdropFilter = '';
        el.style.webkitBackdropFilter = '';
    };
}

/** 指针镜面高光：返回可绑到元素的 ref 与事件处理器 */
export function useSpecular() {
    const onPointerMove = (event) => {
        const el = event.currentTarget;
        if (!el || event.pointerType !== 'mouse') return;
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        el.style.setProperty('--glass-mx', `${((event.clientX - rect.left) / rect.width) * 100}%`);
        el.style.setProperty('--glass-my', `${((event.clientY - rect.top) / rect.height) * 100}%`);
    };
    return { onPointerMove };
}

/**
 * 组件内一键玻璃增强：
 *   const { glassRef, onPointerMove } = useGlass({ refract: true });
 * 模板：<div ref="glassRef" class="glass-regular glass-specular" @pointermove="onPointerMove">
 */
export function useGlass({ refract = false, blur, saturate } = {}) {
    const glassRef = ref(null);
    const { onPointerMove } = useSpecular();
    let dispose = null;

    onMounted(() => {
        if (refract && glassRef.value) {
            dispose = applyRefraction(glassRef.value, { blur, saturate });
        }
    });
    onBeforeUnmount(() => dispose?.());

    return { glassRef, onPointerMove };
}
