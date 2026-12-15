import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { readRawPreference, writeRawPreference } from '../utils/local-preference.js';

export const THEME_MODES = ['system', 'light', 'dark'];
export const BACKGROUND_PRESETS = ['mist', 'stone', 'slate', 'plain'];

export function normalizeBackgroundPreset(value) {
    return BACKGROUND_PRESETS.includes(value) ? value : 'mist';
}

/**
 * 主题三态：system（跟随系统）/ light / dark。
 * - themeMode 是用户选择，持久化在 localStorage `theme`（旧值 light/dark 直接兼容，
 *   无值或非法值视为 system）。
 * - theme 是解析后的实际明暗（'light' | 'dark'），存量组件继续用它。
 * - 首屏防闪由 index.html 内联脚本按同一规则预置 html.dark 与 data-bg。
 * 背景预设：settings.backgroundPreset 为权威（跨设备），本机 localStorage
 * `misub:bg` 只作登录前/首屏镜像。
 */
export const useThemeStore = defineStore('theme', () => {
    const themeMode = ref('system');
    const systemDark = ref(false);
    const backgroundPreset = ref('mist');
    const backgroundAnimation = ref(true);
    let mediaQuery = null;

    const theme = computed(() => {
        if (themeMode.value === 'light') return 'light';
        if (themeMode.value === 'dark') return 'dark';
        return systemDark.value ? 'dark' : 'light';
    });

    function applyThemeClass() {
        if (typeof document === 'undefined') return;
        document.documentElement.classList.toggle('dark', theme.value === 'dark');
        const meta = document.querySelector('meta[name="theme-color"]:not([media])');
        if (meta) meta.setAttribute('content', theme.value === 'dark' ? '#101014' : '#f2f2f4');
    }

    function applyBackgroundPreset(preset, { mirror = true } = {}) {
        backgroundPreset.value = normalizeBackgroundPreset(preset);
        if (typeof document !== 'undefined') {
            document.documentElement.dataset.bg = backgroundPreset.value;
        }
        if (mirror) writeRawPreference('misub:bg', backgroundPreset.value);
    }

    function applyBackgroundAnimation(enabled, { mirror = true } = {}) {
        backgroundAnimation.value = enabled !== false;
        if (typeof document !== 'undefined') {
            document.documentElement.dataset.bgAnim = backgroundAnimation.value ? 'on' : 'off';
        }
        if (mirror) writeRawPreference('misub:bg-anim', backgroundAnimation.value ? 'on' : 'off');
    }

    function initTheme() {
        const saved = readRawPreference('theme');
        themeMode.value = THEME_MODES.includes(saved) ? saved : 'system';
        applyBackgroundPreset(readRawPreference('misub:bg') || 'mist', { mirror: false });
        applyBackgroundAnimation(readRawPreference('misub:bg-anim') !== 'off', { mirror: false });
        if (typeof window !== 'undefined' && window.matchMedia) {
            mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
            systemDark.value = mediaQuery.matches;
            const onChange = (event) => {
                systemDark.value = event.matches;
                if (themeMode.value === 'system') applyThemeClass();
            };
            if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', onChange);
            else if (mediaQuery.addListener) mediaQuery.addListener(onChange);
        }
        applyThemeClass();
    }

    function setThemeMode(mode) {
        if (!THEME_MODES.includes(mode)) return;
        themeMode.value = mode;
        writeRawPreference('theme', mode);
        applyThemeClass();
    }

    /** 存量入口兼容：在三态间循环 */
    function toggleTheme() {
        const next = themeMode.value === 'system' ? 'light' : themeMode.value === 'light' ? 'dark' : 'system';
        setThemeMode(next);
    }

    return {
        theme,
        themeMode,
        backgroundPreset,
        backgroundAnimation,
        initTheme,
        setThemeMode,
        toggleTheme,
        applyBackgroundPreset,
        applyBackgroundAnimation,
    };
});
