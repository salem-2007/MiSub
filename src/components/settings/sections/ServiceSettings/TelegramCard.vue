<script setup>
    import { computed, onMounted, ref } from 'vue';
    import GlassButton from '../../../glass/GlassButton.vue';
    import GlassIcon from '../../../glass/GlassIcon.vue';
    import { api } from '../../../../lib/http.js';
    import { useToastStore } from '../../../../stores/toast.js';
    import Switch from '../../../ui/Switch.vue';
    import CopyButton from '../../../ui/CopyButton.vue';
    import { useI18n } from '../../../../i18n/index.js';

    const { t } = useI18n();

    const props = defineProps({
        settings: {
            type: Object,
            required: true,
        },
    });

    const telegramPushConfig = computed({
        get() {
            return (
                props.settings.telegram_push_config || {
                    enabled: true,
                    bot_token: '',
                    webhook_secret: '',
                    allowed_user_ids: [],
                    allow_all_users: false,
                }
            );
        },
        set(value) {
            props.settings.telegram_push_config = value;
        },
    });

    const allowedUsersStr = computed({
        get() {
            return (telegramPushConfig.value.allowed_user_ids || []).join(', ');
        },
        set(value) {
            const ids = value
                .split(',')
                .map((id) => id.trim())
                .filter(Boolean);
            telegramPushConfig.value = {
                ...telegramPushConfig.value,
                allowed_user_ids: ids,
            };
        },
    });

    const webhookUrl = computed(() => `${window.location.origin}/api/telegram/webhook`);

    const webhookSecret = computed(() => telegramPushConfig.value.webhook_secret?.trim() || '');

    const isWebhookSecretValid = computed(() => {
        return /^[A-Za-z0-9_-]{1,256}$/.test(webhookSecret.value);
    });

    const setWebhookUrl = computed(() => {
        const botToken = telegramPushConfig.value.bot_token?.trim();

        if (!botToken || !isWebhookSecretValid.value) {
            return '';
        }

        return `https://api.telegram.org/bot${botToken}/setWebhook?url=${encodeURIComponent(webhookUrl.value)}&secret_token=${encodeURIComponent(webhookSecret.value)}`;
    });

    // ---- 机器人运维（并入本区块）：白名单 / webhook 状态与一键设置 / 运维开关 ----
    const { showToast } = useToastStore();
    const adminIdsStr = computed({
        get() {
            return (props.settings.telegramAdminChatIds || []).join(', ');
        },
        set(value) {
            props.settings.telegramAdminChatIds = value
                .split(/[,,\s]+/)
                .map((id) => id.trim())
                .filter(Boolean);
        },
    });
    const telegramOps = computed({
        get() {
            if (!props.settings.telegramOps || typeof props.settings.telegramOps !== 'object') {
                props.settings.telegramOps = {
                    enabled: true,
                    allowCommands: true,
                    allowImport: true,
                    notifyOnChange: false,
                };
            }
            return props.settings.telegramOps;
        },
        set(value) {
            props.settings.telegramOps = value;
        },
    });
    const opsStatus = ref(null);
    const opsStatusError = ref('');
    const opsLoading = ref(false);
    const settingWebhook = ref(false);
    async function refreshOpsStatus() {
        opsLoading.value = true;
        opsStatusError.value = '';
        try {
            const result = await api.get('/api/telegram/ops/status');
            opsStatus.value = result?.data || result || null;
            if (result?.success === false) throw new Error(result.message || result.error || 'failed');
        } catch (error) {
            opsStatus.value = null;
            opsStatusError.value = t('shell.core.tgStatusFailed', { message: error.message || '' });
        } finally {
            opsLoading.value = false;
        }
    }
    async function setWebhook() {
        settingWebhook.value = true;
        try {
            const result = await api.post('/api/telegram/ops/set-webhook', {});
            if (result?.success === false) throw new Error(result.message || result.error || 'failed');
            showToast(t('shell.core.tgWebhookDone'), 'success');
            await refreshOpsStatus();
        } catch (error) {
            showToast(t('shell.core.tgWebhookFailed', { message: error.message || '' }), 'error');
        } finally {
            settingWebhook.value = false;
        }
    }
    onMounted(refreshOpsStatus);

    const showSetupGuide = ref(false);
    const showUsageGuide = ref(false);
    const isTesting = ref(false);
    const testResult = ref(null);

    async function testNotification() {
        isTesting.value = true;
        testResult.value = null;

        try {
            const response = await fetch('/api/test_notification', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    botToken: props.settings.BotToken,
                    chatId: props.settings.ChatID,
                }),
            });

            const data = await response.json();
            if (data.success) {
                testResult.value = { success: true, message: t('settings.telegramTestSuccess') };
            } else {
                testResult.value = {
                    success: false,
                    message: data.error || t('settings.telegramTestFailed'),
                    detail: data.detail,
                };
            }
        } catch (error) {
            testResult.value = {
                success: false,
                message: error.message || t('settings.telegramRequestFailed'),
            };
        } finally {
            isTesting.value = false;
        }
    }
</script>

<template>
    <div class="space-y-6">
        <section
            class="bg-white/90 dark:bg-gray-900/70 misub-radius-lg p-5 border border-gray-100/80 dark:border-white/10 shadow-sm space-y-4"
        >
            <div class="flex items-center justify-between gap-4">
                <div>
                    <h3 class="text-base font-semibold text-gray-900 dark:text-white">
                        {{ t('settings.telegramNotifyBotTitle') }}
                    </h3>
                    <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                        {{ t('settings.telegramNotifyBotDesc') }}
                    </p>
                </div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                    <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                        >Bot Token</label
                    >
                    <input
                        v-model="settings.BotToken"
                        type="text"
                        placeholder="123456:ABC-DEF..."
                        class="block w-full px-3 py-2 bg-gray-50 dark:bg-gray-900/50 border border-gray-300 dark:border-gray-600 misub-radius-lg shadow-xs focus-visible:ring-1 focus-visible:ring-blue-500 focus:border-blue-500 sm:text-sm dark:text-white transition-colors"
                    />
                    <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {{ t('settings.telegramBotTokenHint') }}
                    </p>
                </div>
                <div>
                    <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                        >Chat ID</label
                    >
                    <input
                        v-model="settings.ChatID"
                        type="text"
                        placeholder="123456789"
                        class="block w-full px-3 py-2 bg-gray-50 dark:bg-gray-900/50 border border-gray-300 dark:border-gray-600 misub-radius-lg shadow-xs focus-visible:ring-1 focus-visible:ring-blue-500 focus:border-blue-500 sm:text-sm dark:text-white transition-colors"
                    />
                    <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {{ t('settings.telegramChatIdHint') }}
                    </p>
                </div>
            </div>

            <div class="flex flex-col sm:flex-row sm:items-center gap-3">
                <button
                    type="button"
                    class="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium misub-radius-lg disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center justify-center gap-2"
                    :disabled="isTesting || !settings.BotToken || !settings.ChatID"
                    @click="testNotification"
                >
                    <svg
                        v-if="isTesting"
                        class="animate-spin h-4 w-4 text-white"
                        xmlns="http://www.w3.org/2000/svg"
                        fill="none"
                        viewBox="0 0 24 24"
                    >
                        <circle
                            class="opacity-25"
                            cx="12"
                            cy="12"
                            r="10"
                            stroke="currentColor"
                            stroke-width="4"
                        />
                        <path
                            class="opacity-75"
                            fill="currentColor"
                            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                        />
                    </svg>
                    <span>{{
                        isTesting ? t('settings.telegramTesting') : t('settings.telegramSendTest')
                    }}</span>
                </button>

                <div
                    v-if="testResult"
                    class="text-sm"
                    :class="
                        testResult.success
                            ? 'text-green-600 dark:text-green-400'
                            : 'text-red-600 dark:text-red-400'
                    "
                >
                    <span>{{ testResult.message }}</span>
                    <details
                        v-if="testResult.detail"
                        class="mt-2 text-xs font-mono bg-gray-100 dark:bg-gray-900 p-2 rounded max-h-32 overflow-auto"
                    >
                        <summary class="cursor-pointer text-gray-500">
                            {{ t('settings.telegramDetails') }}
                        </summary>
                        <pre>{{ JSON.stringify(testResult.detail, null, 2) }}</pre>
                    </details>
                </div>
            </div>
        </section>

        <section
            class="bg-white/90 dark:bg-gray-900/70 misub-radius-lg p-5 border border-gray-100/80 dark:border-white/10 shadow-sm space-y-6"
        >
            <div class="flex items-center justify-between gap-4">
                <div>
                    <h3 class="text-base font-semibold text-gray-900 dark:text-white">
                        Telegram Push Bot
                    </h3>
                    <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                        {{ t('settings.telegramPushBotDesc') }}
                    </p>
                </div>
                <Switch v-model="telegramPushConfig.enabled" />
            </div>

            <div v-if="telegramPushConfig.enabled" class="space-y-6">
                <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div>
                        <label class="block text-sm font-medium text-gray-700 dark:text-gray-300"
                            >Push Bot Token</label
                        >
                        <input
                            v-model="telegramPushConfig.bot_token"
                            type="text"
                            placeholder="123456:ABC-DEF..."
                            class="mt-1 block w-full px-3 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 misub-radius-md shadow-xs focus-visible:outline-hidden focus-visible:ring-indigo-500 focus:border-indigo-500 sm:text-sm dark:text-white"
                        />
                        <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                            {{ t('settings.telegramPushTokenHint') }}
                        </p>
                    </div>

                    <div>
                        <label class="block text-sm font-medium text-gray-700 dark:text-gray-300">{{
                            t('settings.telegramWebhookSecret')
                        }}</label>
                        <input
                            v-model="telegramPushConfig.webhook_secret"
                            type="text"
                            placeholder="random_secret-token"
                            class="mt-1 block w-full px-3 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 misub-radius-md shadow-xs focus-visible:outline-hidden focus-visible:ring-indigo-500 focus:border-indigo-500 sm:text-sm dark:text-white"
                            :aria-label="t('settings.telegramWebhookSecret')"
                        />
                        <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                            {{ t('settings.telegramWebhookSecretHint') }}
                        </p>
                        <p
                            v-if="webhookSecret && !isWebhookSecretValid"
                            class="mt-1 text-xs text-red-600 dark:text-red-400"
                        >
                            {{ t('settings.telegramWebhookSecretInvalid') }}
                        </p>
                    </div>
                </div>

                <div>
                    <label class="block text-sm font-medium text-gray-700 dark:text-gray-300">{{
                        t('settings.telegramAllowedUsers')
                    }}</label>
                    <textarea
                        v-model="allowedUsersStr"
                        rows="2"
                        placeholder="123456789, 987654321"
                        class="mt-1 block w-full px-3 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 misub-radius-md shadow-xs focus-visible:outline-hidden focus-visible:ring-indigo-500 focus:border-indigo-500 sm:text-sm dark:text-white"
                    />
                    <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {{ t('settings.telegramAllowedUsersHint') }}
                        <a
                            href="https://t.me/userinfobot"
                            target="_blank"
                            class="text-indigo-600 hover:text-indigo-500"
                            >{{ t('settings.telegramGetUserId') }}</a
                        >
                    </p>
                </div>

                <div
                    class="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 misub-radius-md p-4"
                >
                    <div class="flex items-start justify-between gap-4">
                        <div>
                            <label
                                class="block text-sm font-medium text-amber-900 dark:text-amber-200"
                                >{{ t('settings.telegramPublicAccess') }}</label
                            >
                            <p class="mt-1 text-xs text-amber-800 dark:text-amber-300">
                                {{ t('settings.telegramPublicAccessHint') }}
                            </p>
                        </div>
                        <Switch v-model="telegramPushConfig.allow_all_users" />
                    </div>
                </div>

                <div>
                    <label class="block text-sm font-medium text-gray-700 dark:text-gray-300"
                        >Webhook URL</label
                    >
                    <div class="mt-1 flex flex-col gap-2 sm:flex-row sm:items-stretch">
                        <input
                            :value="webhookUrl"
                            type="text"
                            readonly
                            class="flex-1 block w-full min-w-0 h-10 px-3 bg-gray-50 dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg text-sm font-mono dark:text-white"
                        />
                        <CopyButton :value="webhookUrl" class="w-full sm:w-auto" />
                    </div>
                    <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {{ t('settings.telegramWebhookUrlHint') }}
                    </p>
                </div>

                <div v-if="setWebhookUrl">
                    <label class="block text-sm font-medium text-gray-700 dark:text-gray-300">{{
                        t('settings.telegramSetWebhookLink')
                    }}</label>
                    <div class="mt-1 flex flex-col gap-2 sm:flex-row sm:items-stretch">
                        <input
                            :value="setWebhookUrl"
                            type="text"
                            readonly
                            class="flex-1 block w-full min-w-0 h-10 px-3 bg-gray-50 dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg text-sm font-mono dark:text-white"
                            :aria-label="t('settings.telegramSetWebhookLink')"
                        />
                        <CopyButton :value="setWebhookUrl" class="w-full sm:w-auto" />
                    </div>
                    <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {{ t('settings.telegramSetWebhookHint') }}
                    </p>
                </div>

                <div
                    v-else
                    class="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 misub-radius-md p-3"
                >
                    <p class="text-xs text-yellow-700 dark:text-yellow-300">
                        {{ t('settings.telegramSetWebhookEmpty') }}
                    </p>
                </div>

                <div class="flex flex-col sm:flex-row gap-2">
                    <button
                        type="button"
                        class="flex items-center justify-center sm:justify-start gap-2 px-4 py-2 text-sm font-medium misub-radius-md border transition-colors flex-1"
                        :class="
                            showSetupGuide
                                ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-300'
                                : 'bg-white dark:bg-gray-800 border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                        "
                        @click="showSetupGuide = !showSetupGuide"
                    >
                        <span>{{ t('settings.telegramSetupSteps') }}</span>
                    </button>

                    <button
                        type="button"
                        class="flex items-center justify-center sm:justify-start gap-2 px-4 py-2 text-sm font-medium misub-radius-md border transition-colors flex-1"
                        :class="
                            showUsageGuide
                                ? 'bg-green-50 dark:bg-green-900/30 border-green-300 dark:border-green-700 text-green-700 dark:text-green-300'
                                : 'bg-white dark:bg-gray-800 border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                        "
                        @click="showUsageGuide = !showUsageGuide"
                    >
                        <span>{{ t('settings.telegramUsageGuide') }}</span>
                    </button>
                </div>

                <div
                    v-if="showSetupGuide"
                    class="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 misub-radius-md p-4"
                >
                    <ol
                        class="list-decimal list-inside space-y-2 text-sm text-blue-700 dark:text-blue-300"
                    >
                        <li>{{ t('settings.telegramSetupStep1') }}</li>
                        <li>{{ t('settings.telegramSetupStep2') }}</li>
                        <li>{{ t('settings.telegramSetupStep3') }}</li>
                        <li>{{ t('settings.telegramSetupStep4') }}</li>
                    </ol>
                </div>

                <div
                    v-if="showUsageGuide"
                    class="bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 misub-radius-md p-4"
                >
                    <div class="space-y-2 text-sm text-green-700 dark:text-green-300">
                        <p>{{ t('settings.telegramUsageCommands') }}</p>
                        <p>{{ t('settings.telegramUsageImport') }}</p>
                        <p>{{ t('settings.telegramUsageIsolation') }}</p>
                    </div>
                </div>
            </div>
        </section>

        <section class="surface-card core-panel">
            <h2><GlassIcon name="shield" :size="18" /> {{ t('shell.core.tgOpsTitle') }}</h2>
            <p class="core-sub">{{ t('shell.core.tgOpsHint') }}</p>
            <label class="field-label" for="tg-admin-ids">{{ t('shell.core.tgAdminIds') }}</label>
            <input id="tg-admin-ids" v-model="adminIdsStr" class="field-input" autocomplete="off" placeholder="123456789, 987654321" />
            <p class="field-hint">{{ t('shell.core.tgAdminIdsHint') }}</p>
            <div class="tg-ops-switches">
                <label class="check-row"><input v-model="telegramOps.enabled" type="checkbox" />{{ t('shell.core.tgOpsEnabled') }}</label>
                <label class="check-row"><input v-model="telegramOps.allowCommands" type="checkbox" :disabled="!telegramOps.enabled" />{{ t('shell.core.tgOpsCommands') }}</label>
                <label class="check-row"><input v-model="telegramOps.allowImport" type="checkbox" :disabled="!telegramOps.enabled" />{{ t('shell.core.tgOpsImport') }}</label>
                <label class="check-row"><input v-model="telegramOps.notifyOnChange" type="checkbox" :disabled="!telegramOps.enabled" />{{ t('shell.core.tgOpsNotify') }}</label>
            </div>
            <h3 class="tg-ops-subhead">{{ t('shell.core.tgWebhookStatus') }} <span class="tag-chip tag-chip--accent">{{ t('shell.core.immediate') }}</span></h3>
            <p v-if="opsStatus" class="field-hint tg-ops-status">
                <template v-if="opsStatus.webhookUrl || opsStatus.url">{{ opsStatus.webhookUrl || opsStatus.url }}</template>
                <template v-if="opsStatus.pendingUpdateCount != null"> · pending {{ opsStatus.pendingUpdateCount }}</template>
                <template v-if="opsStatus.botUsername"> · @{{ opsStatus.botUsername }}</template>
                <template v-if="opsStatus.lastError"> · {{ opsStatus.lastError }}</template>
            </p>
            <p v-else class="field-hint">{{ opsStatusError || t('shell.core.tgWebhookUnknown') }}</p>
            <div class="tg-ops-actions">
                <GlassButton icon="link" :loading="settingWebhook" @click="setWebhook">{{ t('shell.core.tgWebhookSet') }}</GlassButton>
                <GlassButton icon="refresh" :loading="opsLoading" @click="refreshOpsStatus">{{ t('shell.core.tgWebhookRefresh') }}</GlassButton>
            </div>
        </section>
    </div>
</template>

<style scoped>
    .tg-ops-switches { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px 18px; margin: 12px 0 4px; }
    @media (min-width: 720px) { .tg-ops-switches { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .tg-ops-subhead { font-size: 14px; margin: 18px 0 6px; color: var(--text-1); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .tg-ops-status { overflow-wrap: anywhere; }
    .tg-ops-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
</style>
