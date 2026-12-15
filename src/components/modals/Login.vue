<script setup>
    import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
    import { useRoute } from 'vue-router';
    import GlassIcon from '../glass/GlassIcon.vue';
    import GlassButton from '../glass/GlassButton.vue';
    import LiveGlassCard from '../glass/LiveGlassCard.vue';
    import { useI18n } from '../../i18n/index.js';
    import { api } from '../../lib/http.js';

    /**
     * 登录页：单玻璃面板，密码 + GitHub。后端约定 GET /api/auth/providers
     * → { success, providers:{password,github}, password, github }，
     * GitHub 跳 /api/auth/github（回调 /api/auth/github/callback），未配置不显示。
     * 登录锁定 429 { code:'login_rate_limited', retryAfterSeconds } 展示等待倒计时。
     */
    const props = defineProps({ login: { type: Function, default: null } });
    const { t } = useI18n();
    const route = useRoute();

    const password = ref('');
    const isLoading = ref(false);
    const error = ref('');
    const showPassword = ref(false);
    const providers = ref({ password: true, github: false });
    const securityNotice = ref('');
    const retryAfter = ref(0);
    let retryTimer = null;
    const locked = computed(() => retryAfter.value > 0);
    function startLock(seconds) {
        retryAfter.value = Math.max(0, Math.ceil(Number(seconds) || 0));
        clearInterval(retryTimer);
        if (!retryAfter.value) return;
        retryTimer = setInterval(() => {
            retryAfter.value -= 1;
            if (retryAfter.value <= 0) {
                clearInterval(retryTimer);
                error.value = '';
            }
        }, 1000);
    }
    onBeforeUnmount(() => clearInterval(retryTimer));

    onMounted(async () => {
        try {
            const data = await api.get('/api/auth/providers');
            const payload = data?.providers || data?.data?.providers || data || {};
            providers.value = {
                password: payload.password !== false,
                github: payload.github === true,
            };
        } catch {
            // 接口未上线时只显示密码登录
            providers.value = { password: true, github: false };
        }
    });

    async function submitLogin() {
        if (!password.value) {
            error.value = t('login.passwordRequired');
            return;
        }
        isLoading.value = true;
        error.value = '';
        try {
            await props.login(password.value);
        } catch (err) {
            if (err?.code === 'login_rate_limited' || Number(err?.retryAfterSeconds) > 0) {
                startLock(err.retryAfterSeconds);
                error.value = t('shell.core.loginRateLimited', {
                    seconds: Math.ceil(Number(err.retryAfterSeconds) || 0),
                });
            } else {
                error.value = err.message || t('login.unknownError');
            }
        } finally {
            isLoading.value = false;
        }
    }

    function loginWithGithub() {
        const redirect = route.query?.redirect;
        const suffix =
            typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//')
                ? `?redirect=${encodeURIComponent(redirect)}`
                : '';
        window.location.href = `/api/auth/github${suffix}`;
    }
</script>

<template>
    <LiveGlassCard as="section" fallback-class="glass-thick glass-specular login-panel" class="login-panel" :aria-label="t('shell.login.title')">
        <h1>{{ t('shell.login.title') }}</h1>
        <p class="login-subtitle">{{ t('shell.login.subtitle') }}</p>

        <div v-if="securityNotice" class="login-notice" role="alert">
            <GlassIcon name="shield" :size="17" />
            <span>{{ securityNotice }}</span>
        </div>

        <form v-if="providers.password" class="login-form" @submit.prevent="submitLogin">
            <label class="login-label" for="login-password">{{ t('shell.login.password') }}</label>
            <div class="login-field" :class="{ 'login-field--error': error }">
                <GlassIcon name="lock" :size="18" />
                <input
                    id="login-password"
                    v-model="password"
                    :type="showPassword ? 'text' : 'password'"
                    autocomplete="current-password"
                    :disabled="isLoading || locked"
                    :aria-invalid="Boolean(error)"
                    @input="error = ''"
                />
                <button
                    type="button"
                    class="login-eye"
                    :aria-label="showPassword ? t('login.hidePassword') : t('login.showPassword')"
                    @click="showPassword = !showPassword"
                >
                    <GlassIcon :name="showPassword ? 'eyeOff' : 'eye'" :size="18" />
                </button>
            </div>
            <p v-if="error" class="login-error" role="alert">{{ error }}</p>
            <GlassButton type="submit" variant="primary" block :loading="isLoading" :disabled="locked">
                {{
                    locked
                        ? t('shell.core.loginWait', { seconds: retryAfter })
                        : isLoading
                          ? t('shell.login.verifying')
                          : t('shell.login.submit')
                }}
            </GlassButton>
        </form>

        <template v-if="providers.github">
            <div v-if="providers.password" class="login-divider" aria-hidden="true">
                <span>{{ t('shell.login.or') }}</span>
            </div>
            <GlassButton block icon="github" @click="loginWithGithub">
                {{ t('shell.login.github') }}
            </GlassButton>
        </template>

        <a class="login-back" href="/">{{ t('shell.login.backHome') }}</a>
    </LiveGlassCard>
</template>

<style scoped>
    .login-panel {
        width: min(var(--layout-max-auth), 100%);
        border-radius: var(--sheet-radius);
        padding: var(--hero-pad) var(--card-pad-lg) var(--card-pad-lg);
    }
    .login-panel h1 {
        font-size: var(--title-size);
        margin: 0;
        color: var(--text-1);
        text-align: center;
    }
    .login-subtitle {
        margin: 8px 0 var(--gap-section);
        text-align: center;
        color: var(--text-3);
        font-size: var(--subtitle-size);
    }
    .login-notice {
        display: flex;
        gap: 9px;
        align-items: flex-start;
        padding: 12px var(--field-pad-x);
        border-radius: var(--field-radius);
        background: var(--danger-soft);
        color: var(--danger);
        font-size: var(--caption-size);
        margin-bottom: var(--gap-stack);
    }
    .login-form {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
    .login-label {
        font-size: var(--caption-size);
        font-weight: 600;
        color: var(--text-2);
    }
    .login-field {
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: var(--control-h-lg);
        padding: 4px 8px 4px 16px;
        border: 1px solid var(--border-standard);
        border-radius: var(--radius-pill);
        background: var(--surface-1);
        color: var(--text-3);
    }
    .login-field:focus-within {
        border-color: var(--text-1);
    }
    .login-field--error {
        border-color: var(--danger);
    }
    .login-field input {
        flex: 1;
        min-width: 0;
        border: 0;
        background: transparent;
        color: var(--text-1);
        font-size: 16px;
        outline: none;
        min-height: var(--control-h);
    }
    .login-eye {
        width: var(--icon-btn);
        height: var(--icon-btn);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: var(--radius-pill);
        background: transparent;
        color: var(--text-3);
        cursor: pointer;
        flex-shrink: 0;
    }
    .login-error {
        margin: 0;
        color: var(--danger);
        font-size: var(--caption-size);
    }
    .login-divider {
        display: flex;
        align-items: center;
        gap: 12px;
        margin: var(--gap-stack) 0;
        color: var(--text-3);
        font-size: var(--micro-size);
    }
    .login-divider::before,
    .login-divider::after {
        content: '';
        flex: 1;
        height: 1px;
        background: var(--border-subtle);
    }
    .login-back {
        display: block;
        text-align: center;
        margin-top: 20px;
        padding: 10px;
        color: var(--text-3);
        font-size: 13px;
        text-decoration: none;
    }
    @media (hover: hover) and (pointer: fine) {
        .login-back:hover { color: var(--text-1); }
    }
    .login-eye:active { transform: scale(0.97); }
</style>
