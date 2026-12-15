import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { tokenErrorKind } from '../../src/utils/token-validation.js';
import { searchSettings, SETTINGS_SEARCH_INDEX } from '../../src/utils/settings-search.js';

describe('设置去重', () => {
    it('Token 只在安全分区编辑，基础分区不再重复', async () => {
        const basic = await readFile('src/components/settings/sections/BasicSettings.vue', 'utf8');
        const security = await readFile('src/components/settings/sections/SecuritySettings.vue', 'utf8');
        expect(basic).not.toContain('v-model="settings.mytoken"');
        expect(basic).not.toContain('v-model="settings.enablePublicPage"');
        expect(security).toContain('v-model="settings.mytoken"');
    });

    it('改密与恢复出厂各只有一处', async () => {
        const system = await readFile('src/components/settings/sections/SystemSettings.vue', 'utf8');
        expect(system).not.toContain('/api/settings/password');
        expect(system).not.toContain('handleReset');
        expect(system).not.toContain('exportBackup');
    });

    it('token 校验：保留路径与非法字符', () => {
        expect(tokenErrorKind('settings')).toBe('reserved');
        expect(tokenErrorKind('bad/token')).toBe('chars');
        expect(tokenErrorKind('!luckyss')).toBe('');
        expect(tokenErrorKind('')).toBe('');
    });

    it('设置搜索索引每项唯一归属且可搜', () => {
        const keys = SETTINGS_SEARCH_INDEX.map((i) => i.labelKey);
        expect(new Set(keys).size).toBe(keys.length);
        expect(searchSettings('token', (k) => k).some((i) => i.section === 'security')).toBe(true);
        expect(searchSettings('备份', (k) => k).some((i) => i.section === 'advanced')).toBe(true);
        expect(searchSettings('', (k) => k)).toEqual([]);
    });
});
