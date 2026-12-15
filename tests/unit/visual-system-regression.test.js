import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import Button from '../../src/components/ui/Button.vue';
import Input from '../../src/components/ui/Input.vue';
import FormModal from '../../src/components/shared/FormModal.vue';

const readSource = async (path) =>
    await import('node:fs/promises').then(({ readFile }) => readFile(path, 'utf8'));

describe('MiSub visual system regression', () => {
    it('keeps global UI tokens aligned with the clean dashboard design system', async () => {
        // 重构后 token 收敛到 src/styles/tokens.css + glass.css，main.css 只做
        // Tailwind 映射；简洁色黑白灰、禁用品牌紫 #7170ff。
        const css = [
            await readSource('src/styles/tokens.css'),
            await readSource('src/styles/glass.css'),
            await readSource('src/assets/main.css'),
        ].join('\n');

        expect(css).toContain('--bg-page: #101014');
        expect(css).toContain('--surface-1: #1b1b21');
        expect(css).toContain('--text-1: #f2f2f4');
        expect(css).toContain('--text-2: #c6c6cf');
        expect(css).toContain('--text-3: #93939f');
        expect(css).toContain('--border-subtle: rgba(255, 255, 255, 0.09)');
        expect(css).toContain('--accent: #4e6072');
        expect(css).toContain('--focus-ring: 0 0 0 2px var(--bg-page), 0 0 0 4px var(--focus-ring-color)');
        expect(css).toContain('--radius-sm: 12px');
        expect(css).toContain('--radius-md: 16px');
        expect(css).toContain('--radius-lg: 20px');
        expect(css).toContain('--radius-pill: 999px');
        expect(css).toContain('font-family: var(--font-sans)');
        expect(css).toContain('scroll-behavior: auto');
        expect(css).not.toMatch(/html\s*\{[^}]*scroll-behavior:\s*smooth/s);
        expect(css).not.toContain('#7170ff');
        expect(css).not.toContain('rgba(113, 112, 255');
        expect(css).not.toContain('COSMIC GLASS DESIGN SYSTEM');
        expect(css).not.toContain('Premium, Deep, and Fluid');
    });

    it('uses subdued, consistent button variant classes', () => {
        const primary = mount(Button, { slots: { default: '保存' } });
        expect(primary.classes().join(' ')).toContain('rounded-[var(--misub-radius-md)]');
        expect(primary.classes().join(' ')).toContain('duration-150');

        const primaryButton = primary.find('button');
        expect(primaryButton.classes().join(' ')).toContain('bg-primary-600');
        expect(primaryButton.classes().join(' ')).not.toContain('bg-gradient-to-r');
        expect(primaryButton.classes().join(' ')).not.toContain('shadow-primary-500/20');

        const secondary = mount(Button, {
            props: { variant: 'secondary' },
            slots: { default: '取消' },
        });
        expect(secondary.find('button').classes().join(' ')).toContain('border-white/10');
        expect(secondary.find('button').classes().join(' ')).toContain('dark:bg-white/[0.04]');
    });

    it('uses the shared surface and focus treatment for inputs and modals', () => {
        const input = mount(Input, {
            props: { label: '名称', modelValue: '', placeholder: '输入名称' },
        });
        const inputClasses = input.find('input').classes().join(' ');
        expect(inputClasses).toContain('dark:bg-white/[0.035]');
        expect(inputClasses).toContain('dark:border-white/10');
        expect(inputClasses).toContain('focus-visible:ring-primary-500/30');

        const modal = mount(FormModal, {
            props: { show: true, title: '编辑订阅' },
            attachTo: document.body,
            slots: { default: '<div>content</div>' },
        });
        const html = document.body.innerHTML;
        expect(html).toContain('dark:bg-[var(--surface-panel-dark)]');
        expect(html).toContain('dark:border-white/10');
        expect(html).toContain('backdrop-blur-sm');
        modal.unmount();
    });
});
