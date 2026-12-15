<script setup>
    import { computed, onMounted, ref } from 'vue';
    import { useRouter } from 'vue-router';
    import GlassButton from '../../glass/GlassButton.vue';
    import GlassIcon from '../../glass/GlassIcon.vue';
    import { api } from '../../../lib/http.js';
    import { useToastStore } from '../../../stores/toast.js';
    import { useI18n } from '../../../i18n/index.js';
    import { confirmAction } from '../../../composables/useConfirm.js';
    import { generateHighEntropyToken } from '../../../utils/source-import.js';
    import { tokenErrorKind } from '../../../utils/token-validation.js';

    /**
     * 安全设置（改密首位）：
     * - 改密 POST /api/settings/password { currentPassword, newPassword }，立即生效；
     * - GitHub 状态 GET /api/auth/providers + /api/security/status；
     * - 注销所有设备 POST /api/auth/logout-all；
     * - 默认 Token 强提示用 securityStatus.defaultTokens 标记，生成高熵 Token 填入待保存；
     * - settings.allowPrivateSubscriptionUrls 默认关，风险提示。
     */
    const props = defineProps({
        settings: { type: Object, required: true },
    });
    const { t } = useI18n();
    const router = useRouter();
    const { showToast } = useToastStore();

    const currentPassword = ref('');
    const newPassword = ref('');
    const confirmPassword = ref('');
    const passwordError = ref('');
    const changing = ref(false);
    const githubState = ref('unknown'); // on | off | unknown
    const githubSource = ref('');
    const testingGithub = ref(false);
    if (!props.settings.githubOAuth || typeof props.settings.githubOAuth !== 'object') {
        props.settings.githubOAuth = { clientId: '', clientSecret: '', allowedUsers: '' };
    }
    const siteOrigin = computed(() =>
        typeof window !== 'undefined' ? window.location.origin : ''
    );
    const githubCallbackUrl = computed(() => `${siteOrigin.value}/api/auth/github/callback`);
    async function copyText(text) {
        try {
            await navigator.clipboard.writeText(text);
            showToast(t('shell.core.githubCopied'), 'success');
        } catch {
            showToast(text);
        }
    }
    async function refreshGithubState() {
        testingGithub.value = true;
        try {
            const [providers, status] = await Promise.allSettled([
                api.get('/api/auth/providers'),
                api.get('/api/security/status'),
            ]);
            const payload =
                providers.status === 'fulfilled'
                    ? providers.value?.providers || providers.value?.data?.providers || providers.value
                    : null;
            const statusData =
                status.status === 'fulfilled' ? status.value?.data || status.value : null;
            const github = payload?.github ?? statusData?.githubOAuthEnabled;
            githubState.value = github === true ? 'on' : github === false ? 'off' : 'unknown';
            githubSource.value = statusData?.githubOAuthSource || '';
        } catch {
            githubState.value = 'unknown';
        } finally {
            testingGithub.value = false;
        }
    }
    const securityStatus = ref(props.settings.securityStatus || null);
    const loggingOutAll = ref(false);

    const defaultTokens = computed(() => securityStatus.value?.defaultTokens || {});
    const hasDefaultToken = computed(() => {
        if (securityStatus.value) {
            return Boolean(securityStatus.value.hasDefaultToken ?? defaultTokens.value.hasDefaultToken);
        }
        return props.settings.mytoken === 'auto' || props.settings.profileToken === 'profiles';
    });

    onMounted(async () => {
        try {
            const [providers, status] = await Promise.allSettled([
                api.get('/api/auth/providers'),
                api.get('/api/security/status'),
            ]);
            if (status.status === 'fulfilled') {
                securityStatus.value = status.value?.data || status.value || null;
                if (securityStatus.value && typeof props.settings.allowPrivateSubscriptionUrls !== 'boolean') {
                    props.settings.allowPrivateSubscriptionUrls =
                        securityStatus.value.allowPrivateSubscriptionUrls === true;
                }
            }
            const payload =
                providers.status === 'fulfilled'
                    ? providers.value?.providers || providers.value?.data?.providers || providers.value
                    : null;
            const github =
                payload?.github ?? securityStatus.value?.githubOAuthEnabled;
            githubState.value = github === true ? 'on' : github === false ? 'off' : 'unknown';
            githubSource.value = securityStatus.value?.githubOAuthSource || '';
        } catch {
            githubState.value = 'unknown';
        }
    });

    async function changePassword() {
        passwordError.value = '';
        if (!currentPassword.value) {
            passwordError.value = t('shell.core.passwordCurrentRequired');
            return;
        }
        if (newPassword.value.length < 8) {
            passwordError.value = t('shell.core.passwordTooShort');
            return;
        }
        if (newPassword.value !== confirmPassword.value) {
            passwordError.value = t('shell.core.passwordMismatch');
            return;
        }
        changing.value = true;
        try {
            const result = await api.post('/api/settings/password', {
                currentPassword: currentPassword.value,
                newPassword: newPassword.value,
            });
            if (result?.success === false) throw new Error(result.message || result.error || 'failed');
            showToast(t('shell.core.passwordChanged'), 'success');
            currentPassword.value = '';
            newPassword.value = '';
            confirmPassword.value = '';
            if (securityStatus.value) securityStatus.value.defaultPassword = false;
        } catch (error) {
            passwordError.value = t('shell.core.passwordFailed', { message: error.message || '' });
        } finally {
            changing.value = false;
        }
    }

    async function logoutAll() {
        const ok = await confirmAction({
            message: t('shell.core.logoutAllConfirm'),
            variant: 'danger',
        });
        if (!ok) return;
        loggingOutAll.value = true;
        try {
            const result = await api.post('/api/auth/logout-all', {});
            if (result?.success === false) throw new Error(result.message || result.error || 'failed');
            showToast(t('shell.core.logoutAllDone'), 'success');
            router.push('/login').catch(() => {});
        } catch (error) {
            showToast(t('shell.core.logoutAllFailed', { message: error.message || '' }), 'error');
        } finally {
            loggingOutAll.value = false;
        }
    }

    const myTokenError = computed(() => tokenErrorKind(props.settings.mytoken));
    const profileTokenError = computed(() => tokenErrorKind(props.settings.profileToken));
    function tokenErrorText(kind, reservedKey) {
        if (kind === 'chars') return t('settings.reservedTokenChars');
        if (kind === 'reserved') return t(reservedKey);
        return '';
    }
    function generateToken(field) {
        props.settings[field] = generateHighEntropyToken(24);
        showToast(t('shell.core.tokenGenerated'), 'success');
    }
</script>

<template>
    <div class="security-stack">
        <section class="surface-card core-panel">
            <h2>
                <GlassIcon name="lock" :size="18" /> {{ t('shell.core.changePassword') }}
                <span class="tag-chip tag-chip--accent">{{ t('shell.core.immediate') }}</span>
            </h2>
            <p v-if="securityStatus?.defaultPassword" class="field-error">{{ t('shell.defaultPasswordBanner') }}</p>
            <div class="security-form">
                <div>
                    <label class="field-label" for="sec-current">{{ t('shell.core.currentPassword') }}</label>
                    <input id="sec-current" v-model="currentPassword" type="password" class="field-input" autocomplete="current-password" />
                </div>
                <div>
                    <label class="field-label" for="sec-new">{{ t('shell.core.newPassword') }}</label>
                    <input id="sec-new" v-model="newPassword" type="password" class="field-input" autocomplete="new-password" />
                </div>
                <div>
                    <label class="field-label" for="sec-confirm">{{ t('shell.core.confirmPassword') }}</label>
                    <input id="sec-confirm" v-model="confirmPassword" type="password" class="field-input" autocomplete="new-password" />
                </div>
            </div>
            <p v-if="passwordError" class="field-error" role="alert">{{ passwordError }}</p>
            <GlassButton variant="primary" :loading="changing" @click="changePassword">
                {{ t('shell.core.changePassword') }}
            </GlassButton>
        </section>

        <section class="surface-card core-panel" id="setting-tokens">
            <h2><GlassIcon name="key" :size="18" /> {{ t('shell.core.tokenTitle') }}</h2>
            <p class="core-sub" :class="{ 'security-warn': hasDefaultToken }">
                {{ hasDefaultToken ? t('shell.core.tokenDefaultWarn') : t('shell.core.tokenOk') }}
            </p>
            <div class="security-form">
                <div>
                    <label class="field-label" for="sec-mytoken">
                        {{ t('shell.core.myToken') }}
                        <span v-if="defaultTokens.mytokenIsDefault" class="tag-chip tag-chip--danger">{{ t('shell.core.defaultTag') }}</span>
                    </label>
                    <div class="security-token-row">
                        <input id="sec-mytoken" v-model="settings.mytoken" class="field-input security-mono" autocomplete="off" />
                        <GlassButton icon="refresh" @click="generateToken('mytoken')">{{ t('shell.core.generateToken') }}</GlassButton>
                    </div>
                    <p v-if="myTokenError" class="field-error">{{ tokenErrorText(myTokenError, 'settings.reservedPathSubscriptionToken') }}</p>
                    <p class="field-hint">{{ t('settings.subscriptionTokenRotationHint') }}</p>
                </div>
                <div>
                    <label class="field-label" for="sec-profile-token">
                        {{ t('shell.core.profileToken') }}
                        <span v-if="defaultTokens.profileTokenIsDefault" class="tag-chip tag-chip--danger">{{ t('shell.core.defaultTag') }}</span>
                    </label>
                    <div class="security-token-row">
                        <input id="sec-profile-token" v-model="settings.profileToken" class="field-input security-mono" autocomplete="off" />
                        <GlassButton icon="refresh" @click="generateToken('profileToken')">{{ t('shell.core.generateToken') }}</GlassButton>
                    </div>
                    <p v-if="profileTokenError" class="field-error">{{ tokenErrorText(profileTokenError, 'settings.reservedPathProfileToken') }}</p>
                </div>
            </div>
        </section>

        <section class="surface-card core-panel" id="setting-github">
            <h2>
                <GlassIcon name="github" :size="18" /> {{ t('shell.core.githubTitle') }}
                <span
                    class="tag-chip"
                    :class="githubState === 'on' ? 'tag-chip--accent' : 'tag-chip--danger'"
                >
                    {{ githubState === 'on' ? t('shell.core.githubOn').split('。')[0] : githubState === 'off' ? t('shell.core.githubOff').split('。')[0] : '…' }}
                </span>
            </h2>
            <p class="core-sub">
                {{
                    githubState === 'on'
                        ? t('shell.core.githubOn')
                        : githubState === 'off'
                          ? t('shell.core.githubOff')
                          : t('shell.core.githubUnknown')
                }}
                <template v-if="githubSource === 'env'"> {{ t('shell.core.githubSourceEnv') }}</template>
                <template v-else-if="githubSource === 'settings'"> {{ t('shell.core.githubSourceSettings') }}</template>
            </p>
            <ol class="github-steps">
                <li>
                    {{ t('shell.core.githubStep1') }}
                    <a
                        href="https://github.com/settings/applications/new"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="github-link"
                    >{{ t('shell.core.githubCreateApp') }} ↗</a>
                </li>
                <li>{{ t('shell.core.githubStep2') }}</li>
                <li>{{ t('shell.core.githubStep3') }}</li>
            </ol>
            <div class="security-form">
                <div>
                    <label class="field-label" for="gh-homepage">{{ t('shell.core.githubHomepage') }}</label>
                    <div class="security-token-row">
                        <input id="gh-homepage" :value="siteOrigin" readonly class="field-input security-mono" />
                        <GlassButton icon="copy" @click="copyText(siteOrigin)">{{ t('shell.core.githubCopy') }}</GlassButton>
                    </div>
                </div>
                <div>
                    <label class="field-label" for="gh-callback">{{ t('shell.core.githubCallback') }}</label>
                    <div class="security-token-row">
                        <input id="gh-callback" :value="githubCallbackUrl" readonly class="field-input security-mono" />
                        <GlassButton icon="copy" @click="copyText(githubCallbackUrl)">{{ t('shell.core.githubCopy') }}</GlassButton>
                    </div>
                </div>
                <div>
                    <label class="field-label" for="gh-client-id">{{ t('shell.core.githubClientId') }}</label>
                    <input id="gh-client-id" v-model="settings.githubOAuth.clientId" class="field-input security-mono" autocomplete="off" placeholder="Ov23li…" />
                </div>
                <div>
                    <label class="field-label" for="gh-client-secret">{{ t('shell.core.githubClientSecret') }}</label>
                    <input
                        id="gh-client-secret"
                        v-model="settings.githubOAuth.clientSecret"
                        type="password"
                        class="field-input security-mono"
                        autocomplete="new-password"
                        :placeholder="settings.githubOAuth.hasClientSecret ? t('shell.core.githubSecretSet') : t('shell.core.githubSecretEmpty')"
                    />
                </div>
                <div>
                    <label class="field-label" for="gh-allowed">{{ t('shell.core.githubAllowedUsers') }}</label>
                    <input id="gh-allowed" v-model="settings.githubOAuth.allowedUsers" class="field-input" autocomplete="off" placeholder="salem-2007" />
                    <p class="field-hint">{{ t('shell.core.githubAllowedHint') }}</p>
                </div>
            </div>
            <p class="field-hint">{{ t('shell.core.githubEnvHint') }}</p>
            <GlassButton icon="refresh" :loading="testingGithub" @click="refreshGithubState">
                {{ t('shell.core.githubTest') }}
            </GlassButton>
            <h2 class="security-subhead">
                {{ t('shell.core.logoutAll') }}
                <span class="tag-chip tag-chip--accent">{{ t('shell.core.immediate') }}</span>
            </h2>
            <p class="core-sub">{{ t('shell.core.logoutAllHint') }}</p>
            <GlassButton variant="danger" icon="logout" :loading="loggingOutAll" @click="logoutAll">
                {{ t('shell.core.logoutAll') }}
            </GlassButton>
        </section>

        <section class="surface-card core-panel" id="setting-private-urls">
            <h2><GlassIcon name="shield" :size="18" /> {{ t('shell.core.privateTitle') }}</h2>
            <label class="check-row">
                <input v-model="settings.allowPrivateSubscriptionUrls" type="checkbox" />
                {{ t('shell.core.privateLabel') }}
            </label>
            <p class="field-hint security-warn">{{ t('shell.core.privateRisk') }}</p>
        </section>
    </div>
</template>

<style scoped>
    .security-stack { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
    .security-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; margin-bottom: 14px; }
    @media (min-width: 720px) { .security-form { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .security-token-row { display: flex; gap: 8px; flex-wrap: wrap; }
    .security-token-row .field-input { flex: 1 1 180px; }
    .security-mono { font-family: var(--font-mono); font-size: 13px; }
    .security-warn { color: var(--danger); }
    .security-subhead { margin-top: 18px; }
    .github-steps { margin: 0 0 14px; padding-left: 20px; color: var(--text-2); font-size: var(--body-size); line-height: 1.7; }
    .github-link { color: var(--text-1); font-weight: 650; text-underline-offset: 3px; white-space: nowrap; }
</style>
