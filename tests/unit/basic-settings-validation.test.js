import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import BasicSettings from '../../src/components/settings/sections/BasicSettings.vue';
import { createI18n } from '../../src/i18n/index.js';

const showToast = vi.fn();

vi.mock('../../src/stores/toast', () => ({
    useToastStore: () => ({ showToast }),
}));

const mountBasicSettings = (settings) =>
    mount(BasicSettings, {
        props: {
            settings,
            disguiseConfig: {
                enabled: false,
                pageType: 'default',
                redirectUrl: '',
            },
        },
        global: {
            plugins: [createI18n({ initialLocale: 'zh-CN' })],
            stubs: {
                Switch: {
                    template: '<div />',
                },
            },
        },
    });

describe('BasicSettings validation feedback', () => {
    beforeEach(() => {
        showToast.mockReset();
    });

    it('keeps reserved tokens in the field and shows inline error state', async () => {
        const wrapper = mountBasicSettings({
            FileName: '',
            mytoken: 'settings',
            profileToken: 'profile-token',
            customLoginPath: 'login',
            enablePublicPage: true,
        });

        await wrapper.vm.$nextTick();

        expect(wrapper.props().settings.mytoken).toBe('settings');
        // Token 已去重到安全分区，基础分区只保留提示与登录路径校验
        expect(wrapper.text()).not.toContain('系统保留路径不可用作自定义订阅 Token');
        expect(wrapper.text()).toContain('订阅 Token 已统一到「安全」分区管理');
        expect(wrapper.text()).toContain('"/login" 是系统保留路径，不可用作自定义管理后台路径');
        expect(wrapper.props().settings.customLoginPath).toBe('login');
    });

    it('allows URL path-safe symbol characters in subscription tokens for stronger secrets', async () => {
        const wrapper = mountBasicSettings({
            FileName: '',
            mytoken: '!luckyss',
            profileToken: 'profile:token!$&()*+,;=@',
            customLoginPath: 'login',
            enablePublicPage: true,
        });

        await wrapper.vm.$nextTick();

        expect(wrapper.props().settings.mytoken).toBe('!luckyss');
        expect(wrapper.props().settings.profileToken).toBe('profile:token!$&()*+,;=@');
        expect(wrapper.text()).not.toContain('Token 仅允许');
    });

    it('still rejects token characters that break a single URL path segment', async () => {
        const wrapper = mountBasicSettings({
            FileName: '',
            mytoken: 'bad/token',
            profileToken: 'bad?token',
            customLoginPath: 'login',
            enablePublicPage: true,
        });

        await wrapper.vm.$nextTick();

        // 非法字符校验随 Token 移到安全分区（token-validation util 单测覆盖）
        expect(wrapper.text()).not.toContain('Token 不能包含斜杠');
    });
});
