import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { shouldShowStarPrompt, GITHUB_REPO_URL } from '../../src/utils/public-extras.js';
import StarPromptModal from '../../src/components/public/StarPromptModal.vue';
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

    it('admin settings card defaults extras on and toggles write back', async () => {
        const settings = {};
        const wrapper = mount(PublicExtrasSettings, { props: { settings } });
        expect(settings.publicPageExtras).toEqual({
            starPromptEnabled: true,
            visitCounterEnabled: true,
        });
        expect(wrapper.text()).toContain('复制后邀请点 Star');
        const switches = wrapper.findAll('input[type="checkbox"]');
        expect(switches).toHaveLength(2);
        await switches[0].setValue(false);
        expect(settings.publicPageExtras.starPromptEnabled).toBe(false);
    });

});
