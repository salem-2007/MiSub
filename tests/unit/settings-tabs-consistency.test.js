import { describe, expect, it } from 'vitest';

const readSource = async (path) =>
    await import('node:fs/promises').then(({ readFile }) => readFile(path, 'utf8'));

/**
 * 设置信息架构一致性（重构后）：设置只留页面（旧设置弹窗/双容器退役），
 * 子路由 /settings/:section 由 router/navigation.js 的 SETTINGS_SECTIONS
 * 单份配置驱动，SettingsView 必须渲染每一个 section，避免点开空白
 * （历史上弹窗漏渲染 custom-page、漏传 handleReset 就是双份实现导致的）。
 */
describe('设置页信息架构一致性', () => {
    it('SettingsView 渲染 SETTINGS_SECTIONS 声明的每一个 section', async () => {
        const navigation = await readSource('src/router/navigation.js');
        const block = navigation.match(/export const SETTINGS_SECTIONS = \[([\s\S]*?)\n\];/);
        expect(block).toBeTruthy();
        const sectionIds = [...block[1].matchAll(/\{\s*id:\s*'([a-z-]+)'/g)].map((m) => m[1]);
        expect(sectionIds.length).toBeGreaterThan(0);

        const view = await readSource('src/views/SettingsView.vue');
        // advanced 走 v-else 兜底渲染，其余 section 显式判断
        const missing = sectionIds.filter(
            (id) => id !== 'advanced' && !view.includes(`section === '${id}'`)
        );
        expect(missing, `SettingsView 未渲染这些 section：${missing.join(', ')}`).toEqual([]);
        expect(view).toContain('v-else');
    });

    it('保存倒计时与立即刷新入口在设置页内提供', async () => {
        const view = await readSource('src/views/SettingsView.vue');
        expect(view).toContain('restartCountdown !== null');
        expect(view).toContain("t('settings.reloadCountdown'");
        expect(view).toContain("t('settings.reloadNow'");
        expect(view).toContain('@click="reloadNow"');
    });

    it('设置只有一个页面入口，恢复出厂接线完整', async () => {
        const view = await readSource('src/views/SettingsView.vue');
        // 恢复出厂只保留一处（系统与数据危险区），不再与 SystemSettings 重复
        expect(view.match(/@click="handleReset"/g)).toHaveLength(1);
        expect(view).toContain('@click="handleReset"');

        // 路由与外壳不再引用旧设置弹窗（SettingsModal/SettingsPanel 已退役为死代码）
        for (const path of ['src/router/index.js', 'src/layouts/AdminLayout.vue', 'src/App.vue']) {
            const source = await readSource(path);
            expect(source, `${path} 不应再引用旧设置弹窗`).not.toContain('SettingsModal');
            expect(source, `${path} 不应再引用旧设置弹窗`).not.toContain('SettingsPanel');
        }
    });
});
