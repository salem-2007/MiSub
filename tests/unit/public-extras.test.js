import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import {
    shouldShowStarPrompt,
    shouldShowMascot,
    hideMascot,
    GITHUB_REPO_URL,
} from '../../src/utils/public-extras.js';
import StarPromptModal from '../../src/components/public/StarPromptModal.vue';
import DragonMascot from '../../src/components/public/DragonMascot.vue';
import PublicExtrasSettings from '../../src/components/settings/sections/PublicExtrasSettings.vue';
import { setLocale } from '../../src/i18n/index.js';

describe('public extras preferences', () => {
    beforeEach(() => {
        localStorage.clear();
        setLocale('zh-CN');
    });

    it('star prompt shows on every copy, only admin switch can disable', () => {
        expect(shouldShowStarPrompt({})).toBe(true);
        expect(shouldShowStarPrompt(undefined)).toBe(true);
        expect(shouldShowStarPrompt({ starPromptEnabled: false })).toBe(false);
        expect(shouldShowStarPrompt({ starPromptEnabled: true })).toBe(true);
    });

    it('mascot shows by default, respects admin switch and local hide', () => {
        expect(shouldShowMascot({})).toBe(true);
        expect(shouldShowMascot({ mascotEnabled: false })).toBe(false);
        hideMascot();
        expect(shouldShowMascot({ mascotEnabled: true })).toBe(false);
    });

    it('star modal links to the GitHub repo; 本次关闭 does not dismiss permanently', async () => {
        const wrapper = mount(StarPromptModal, {
            props: { show: true },
            global: { stubs: { Teleport: true } },
        });
        const link = wrapper.find(`a[href="${GITHUB_REPO_URL}"]`);
        expect(link.exists()).toBe(true);
        expect(link.attributes('target')).toBe('_blank');
        expect(wrapper.text()).toContain('Star');
        expect(wrapper.text()).toContain('本次关闭');
        expect(wrapper.text()).not.toContain('不再提示');
        expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);

        const closeButton = wrapper
            .findAll('button')
            .find((button) => button.text().includes('本次关闭'));
        await closeButton.trigger('click');
        // 只关本次，下次复制还会弹
        expect(shouldShowStarPrompt({ starPromptEnabled: true })).toBe(true);
        expect(wrapper.emitted('update:show')).toEqual([[false]]);
    });

    it('mascot bubble shows region and visitor number, close persists', async () => {
        const wrapper = mount(DragonMascot, {
            props: {
                visit: {
                    region: { label: 'Shenzhen · Guangdong · CN' },
                    visitorNo: 42,
                    uvToday: 7,
                },
            },
        });
        expect(wrapper.text()).toContain('欢迎来到 MiSub');
        expect(wrapper.text()).toContain('Shenzhen');
        expect(wrapper.text()).toContain('第 42 位访客');
        expect(wrapper.text()).toContain('今天已有 7 位');

        // 点看板娘收起气泡，再点重新打开
        await wrapper.find('.mascot-body').trigger('click');
        expect(wrapper.find('.mascot-bubble').exists()).toBe(false);
        await wrapper.find('.mascot-body').trigger('click');
        expect(wrapper.find('.mascot-bubble').exists()).toBe(true);

        await wrapper.find('.mascot-close').trigger('click');
        expect(wrapper.emitted('close')).toHaveLength(1);
        expect(shouldShowMascot({})).toBe(false);
    });

    it('admin settings card defaults extras on and toggles write back', async () => {
        const settings = {};
        const wrapper = mount(PublicExtrasSettings, { props: { settings } });
        expect(settings.publicPageExtras).toEqual({
            starPromptEnabled: true,
            visitCounterEnabled: true,
            mascotEnabled: true,
        });
        expect(wrapper.text()).toContain('复制后邀请点 Star');
        const switches = wrapper.findAll('input[type="checkbox"]');
        expect(switches).toHaveLength(3);
        await switches[0].setValue(false);
        expect(settings.publicPageExtras.starPromptEnabled).toBe(false);
    });

    it('mascot without visit data only greets', () => {
        const wrapper = mount(DragonMascot, { props: { visit: null } });
        expect(wrapper.text()).toContain('欢迎来到 MiSub');
        expect(wrapper.text()).not.toContain('位访客');
    });
});
