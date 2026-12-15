/**
 * 回归测试：品牌 LOGO 的跳转目标。
 *
 * 已登录时若 LOGO 仍指向 "/"，点击后会先挂载 HomeView 再由 watchEffect
 * replace 到概览，导致组件树被卸载后重新挂载（定时器重启、数据重复校验、
 * 界面闪烁），并且多绕一跳无意义的路由。
 * 重构后旧 Header/NavBar 已退役：后台外壳（AdminLayout）LOGO 直接指向
 * /overview；BrandLogo 默认指向 "/"、支持自定义目标。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import BrandLogo from '../../src/components/layout/BrandLogo.vue';
import AdminLayout from '../../src/layouts/AdminLayout.vue';
import { createI18n } from '../../src/i18n/index.js';

function makeRouter() {
    return createRouter({
        history: createMemoryHistory(),
        routes: [
            { path: '/', component: { render: () => null } },
            { path: '/overview', component: { render: () => null } },
            { path: '/sources', component: { render: () => null } },
            { path: '/explore', component: { render: () => null } },
            { path: '/login', component: { render: () => null } },
        ],
    });
}

async function mountWithPlugins(component, options = {}) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = makeRouter();
    await router.push('/sources');
    await router.isReady();
    const wrapper = mount(component, {
        global: {
            plugins: [pinia, router, createI18n({ initialLocale: 'zh-CN' })],
            ...(options.global || {}),
        },
        ...options,
    });
    return wrapper;
}

describe('品牌 LOGO 跳转目标', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
    });

    it('BrandLogo 默认指向首页 /', async () => {
        const wrapper = await mountWithPlugins(BrandLogo);
        expect(wrapper.find('.nav-brand-wrap').attributes('href')).toBe('/');
        wrapper.unmount();
    });

    it('BrandLogo 支持自定义跳转目标', async () => {
        const wrapper = await mountWithPlugins(BrandLogo, { props: { to: '/overview' } });
        expect(wrapper.find('.nav-brand-wrap').attributes('href')).toBe('/overview');
        wrapper.unmount();
    });

    it('后台外壳（已登录）LOGO 直接指向 /overview，不绕首页重定向', async () => {
        const wrapper = await mountWithPlugins(AdminLayout, {
            slots: { default: '<div>content</div>' },
        });
        const brand = wrapper.find('.admin-brand');
        expect(brand.exists()).toBe(true);
        expect(brand.attributes('href')).toBe('/overview');
        expect(wrapper.find('.admin-topbar-brand').attributes('href')).toBe('/overview');
        wrapper.unmount();
    });
});
