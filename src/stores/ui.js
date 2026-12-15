import { defineStore } from 'pinia';
import { ref } from 'vue';
import { readRawPreference, writeRawPreference } from '../utils/local-preference.js';

/**
 * 外壳 UI 状态。旧三栏 legacy 已退役：layoutMode 恒为 'modern'，
 * toggleLayout 保留为空操作兼容存量调用点，新代码不要再用。
 */
export const useUIStore = defineStore('ui', () => {
    const isSettingsModalVisible = ref(false);
    const layoutMode = ref('modern');
    const sidebarCollapsed = ref(readRawPreference('misub:sidebar-collapsed') === '1');
    const commandOpen = ref(false);

    function show() {
        isSettingsModalVisible.value = true;
    }
    function hide() {
        isSettingsModalVisible.value = false;
    }
    function toggleLayout() {
        // legacy 三栏已退役，单外壳
    }
    function setSidebarCollapsed(value) {
        sidebarCollapsed.value = Boolean(value);
        writeRawPreference('misub:sidebar-collapsed', sidebarCollapsed.value ? '1' : '0');
    }
    function toggleSidebar() {
        setSidebarCollapsed(!sidebarCollapsed.value);
    }

    return {
        isSettingsModalVisible,
        layoutMode,
        sidebarCollapsed,
        commandOpen,
        show,
        hide,
        toggleLayout,
        setSidebarCollapsed,
        toggleSidebar,
    };
});
