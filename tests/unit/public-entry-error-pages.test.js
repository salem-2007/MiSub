import { describe, it, expect } from 'vitest';
import { NAV_GROUPS, commandPageItems } from '../../src/router/navigation.js';
import { renderDisguisePage } from '../../functions/modules/disguise-page.js';

describe('public page entry', () => {
    it('is reachable from the admin navigation and command palette', () => {
        const items = NAV_GROUPS.flatMap((g) => g.items);
        const pub = items.find((i) => i.id === 'public');
        expect(pub?.path).toBe('/explore');
        expect(commandPageItems().some((i) => i.path === '/explore')).toBe(true);
    });
});

describe('disguise / subscription error page', () => {
    it('uses neutral colors, no purple-blue gradient', async () => {
        const html = await renderDisguisePage({ enabled: true, pageType: 'page' }).text();
        expect(html).not.toContain('#667eea');
        expect(html).not.toContain('#764ba2');
        expect(html).toContain('prefers-color-scheme: dark');
        expect(html).toContain('prefers-reduced-motion');
    });
});
