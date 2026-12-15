import { describe, it, expect } from 'vitest';
import {
    resolveGithubOAuthConfig,
    isGithubOAuthConfigured,
} from '../../functions/modules/security/github-oauth.js';

const settings = {
    githubOAuth: { clientId: 'cid', clientSecret: 'sec', allowedUsers: 'salem-2007, dsvab' },
};

describe('github oauth config resolution', () => {
    it('uses site settings when env is not configured', () => {
        const cfg = resolveGithubOAuthConfig({}, settings);
        expect(cfg.source).toBe('settings');
        expect(cfg.allowedUsers).toEqual(['salem-2007', 'dsvab']);
        expect(isGithubOAuthConfigured({}, settings)).toBe(true);
    });
    it('environment variables take priority over settings', () => {
        const cfg = resolveGithubOAuthConfig(
            {
                GITHUB_CLIENT_ID: 'env-id',
                GITHUB_CLIENT_SECRET: 'env-sec',
                GITHUB_ALLOWED_USERS: 'envuser',
            },
            settings
        );
        expect(cfg.source).toBe('env');
        expect(cfg.clientId).toBe('env-id');
    });
    it('requires allowlist: incomplete config stays disabled', () => {
        expect(
            isGithubOAuthConfigured({}, { githubOAuth: { clientId: 'a', clientSecret: 'b' } })
        ).toBe(false);
        expect(isGithubOAuthConfigured({}, {})).toBe(false);
    });
});
