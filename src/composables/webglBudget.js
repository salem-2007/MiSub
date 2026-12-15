/**
 * 同屏 WebGL 表面总预算：LiquidGlass 试点（LiveGlassCard）与流体流量卡
 * （FluidTrafficCard）合计至多 2 个表面。先挂载者得，后来者走静态 fallback。
 */
const MAX_SURFACES = 2;
let active = 0;

export function claimWebglSurface() {
    if (active >= MAX_SURFACES) return false;
    active += 1;
    return true;
}

export function releaseWebglSurface() {
    active = Math.max(0, active - 1);
}
