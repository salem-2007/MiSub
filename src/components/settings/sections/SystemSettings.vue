<script setup>
    import { useToastStore } from '../../../stores/toast.js';
    import Input from '../../ui/Input.vue';
    import Switch from '../../ui/Switch.vue';
    import CopyButton from '../../ui/CopyButton.vue';
    import { useI18n } from '../../../i18n/index.js';

    const props = defineProps({
        settings: {
            type: Object,
            required: true,
        },
    });

    const { showToast } = useToastStore();
    const { t } = useI18n();

    const ensureExternalApiDefaults = (settings) => {
        if (!settings.externalApi || typeof settings.externalApi !== 'object') {
            settings.externalApi = { enabled: false, tokens: [{ name: 'default', token: '' }] };
            return;
        }

        if (
            !Array.isArray(settings.externalApi.tokens) ||
            settings.externalApi.tokens.length === 0
        ) {
            settings.externalApi.tokens = [{ name: 'default', token: '' }];
            return;
        }

        settings.externalApi.tokens = settings.externalApi.tokens.map((item, index) => ({
            name: String(item?.name || `token-${index + 1}`).trim() || `token-${index + 1}`,
            token: String(item?.token || '').trim(),
        }));
    };

    const buildExternalApiToken = () => {
        if (globalThis.crypto?.getRandomValues) {
            const bytes = new Uint8Array(18);
            globalThis.crypto.getRandomValues(bytes);
            return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
        }
        return `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
    };

    ensureExternalApiDefaults(props.settings);

    const handleGenerateExternalApiToken = (settings) => {
        ensureExternalApiDefaults(settings);
        settings.externalApi.tokens[0].token = buildExternalApiToken();
        showToast(t('systemSettings.externalApiTokenGenerated'), 'success');
    };

    const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS subscription_node_snapshots (
    subscription_id TEXT PRIMARY KEY,
    config_fingerprint TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    nodes_json TEXT NOT NULL DEFAULT '[]',
    node_count INTEGER NOT NULL DEFAULT 0,
    user_info_json TEXT,
    last_success_at DATETIME,
    last_attempt_at DATETIME,
    last_error TEXT,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 超大订阅的节点分片（单条订阅节点过多时按 256KB 切片）
CREATE TABLE IF NOT EXISTS subscription_node_snapshot_chunks (
    subscription_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    nodes_json TEXT NOT NULL,
    PRIMARY KEY (subscription_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_node_snapshot_chunks_sub ON subscription_node_snapshot_chunks(subscription_id);

CREATE INDEX IF NOT EXISTS idx_node_snapshots_refresh ON subscription_node_snapshots(last_success_at);

CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_updated_at ON subscriptions(updated_at);
CREATE INDEX IF NOT EXISTS idx_profiles_updated_at ON profiles(updated_at);
CREATE INDEX IF NOT EXISTS idx_settings_updated_at ON settings(updated_at);`;

    const emit = defineEmits(['migrate']);
</script>

<template>
    <div class="space-y-6">
        <div
            class="rounded-xl border border-gray-100/80 bg-white/90 p-5 shadow-sm dark:border-white/10 dark:bg-gray-900/70"
        >
            <div class="mb-5 flex items-start gap-3">
                <div
                    class="flex h-10 w-10 items-center justify-center rounded-xl bg-orange-500/10 text-orange-600 dark:text-orange-300"
                >
                    <svg
                        xmlns="http://www.w3.org/2000/svg"
                        class="h-5 w-5"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                    >
                        <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4m0 5c0 2.21-3.582 4-8 4s-8-1.79-8-4"
                        />
                    </svg>
                </div>
                <div class="space-y-1">
                    <h3 class="text-base font-semibold text-gray-900 dark:text-white">
                        {{ t('systemSettings.storageTypeTitle') }}
                    </h3>
                    <p class="text-sm text-gray-500 dark:text-gray-400">
                        {{ t('systemSettings.storageTypeDesc') }}
                    </p>
                </div>
            </div>
            <div class="space-y-3">
                <div class="flex items-center">
                    <input
                        type="radio"
                        value="kv"
                        v-model="settings.storageType"
                        class="h-4 w-4 text-indigo-600 focus-visible:ring-indigo-500 border-gray-300 dark:border-gray-600 dark:bg-gray-800"
                        :aria-label="t('systemSettings.kvStorage')"
                    />
                    <span class="ml-3 text-sm dark:text-gray-300">{{
                        t('systemSettings.kvStorage')
                    }}</span>
                </div>
                <div class="flex items-center">
                    <input
                        type="radio"
                        value="d1"
                        v-model="settings.storageType"
                        class="h-4 w-4 text-indigo-600 focus-visible:ring-indigo-500 border-gray-300 dark:border-gray-600 dark:bg-gray-800"
                        :aria-label="t('systemSettings.d1DatabaseRecommended')"
                    />
                    <span class="ml-3 text-sm dark:text-gray-300">{{
                        t('systemSettings.d1DatabaseRecommended')
                    }}</span>
                </div>

                <div
                    v-if="settings.storageType === 'kv'"
                    class="mt-4 p-4 bg-blue-50/80 dark:bg-blue-900/20 misub-radius-lg border border-blue-100/80 dark:border-blue-800/60"
                >
                    <h4 class="text-sm font-medium text-blue-800 dark:text-blue-300 mb-2">
                        {{ t('systemSettings.migrateToD1') }}
                    </h4>
                    <p class="text-xs text-blue-600 dark:text-blue-400 mb-3">
                        {{ t('systemSettings.d1MigrationDesc') }}
                    </p>
                    <ol
                        class="list-decimal list-inside text-xs text-blue-600 dark:text-blue-400 mb-3 space-y-1"
                    >
                        <li><span v-html="t('systemSettings.d1StepCreate')"></span></li>
                        <li><span v-html="t('systemSettings.d1StepSchema')"></span></li>
                        <li>{{ t('systemSettings.d1StepMigrate') }}</li>
                    </ol>
                    <div class="flex flex-col sm:flex-row gap-3">
                        <button
                            @click="emit('migrate')"
                            class="px-4 py-2 text-sm font-medium text-white misub-radius-lg transition-colors duration-200 bg-blue-600 hover:bg-blue-700 flex items-center justify-center min-w-[120px] shadow-sm"
                        >
                            {{ t('systemSettings.startMigration') }}
                        </button>
                        <CopyButton :value="SCHEMA_SQL" :label="t('systemSettings.copySchemaSql')" />
                    </div>
                </div>
            </div>
        </div>

        <div
            class="rounded-xl border border-gray-100/80 bg-white/90 p-5 shadow-sm dark:border-white/10 dark:bg-gray-900/70"
        >
            <div class="mb-5 flex items-start gap-3">
                <div
                    class="flex h-10 w-10 items-center justify-center rounded-xl bg-violet-500/10 text-violet-600 dark:text-violet-300"
                >
                    <svg
                        xmlns="http://www.w3.org/2000/svg"
                        class="h-5 w-5"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                    >
                        <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2h-1V7a5 5 0 00-10 0v4H6a2 2 0 00-2 2v6a2 2 0 002 2h6z"
                        />
                    </svg>
                </div>
                <div class="space-y-1 flex-1">
                    <h3 class="text-base font-semibold text-gray-900 dark:text-white">
                        {{ t('systemSettings.externalApiTitle') }}
                    </h3>
                    <p class="text-sm text-gray-500 dark:text-gray-400">
                        {{ t('systemSettings.externalApiDesc') }}
                    </p>
                </div>
                <Switch
                    v-model="settings.externalApi.enabled"
                    @update:modelValue="ensureExternalApiDefaults(settings)"
                />
            </div>

            <div
                class="space-y-4 rounded-xl border border-violet-100 bg-violet-50/50 p-4 dark:border-violet-900/30 dark:bg-violet-900/10"
            >
                <p class="text-xs leading-5 text-violet-700 dark:text-violet-300">
                    {{ t('systemSettings.externalApiHint') }}
                </p>
                <p class="text-xs leading-5 text-gray-500 dark:text-gray-400">
                    {{ t('systemSettings.externalApiPathHint') }}
                </p>

                <div class="grid gap-4 md:grid-cols-2">
                    <Input
                        :label="t('systemSettings.externalApiTokenName')"
                        v-model="settings.externalApi.tokens[0].name"
                        :placeholder="t('systemSettings.externalApiTokenNamePlaceholder')"
                    />
                    <Input
                        :label="t('systemSettings.externalApiTokenValue')"
                        v-model="settings.externalApi.tokens[0].token"
                        :placeholder="t('systemSettings.externalApiTokenValuePlaceholder')"
                    />
                </div>

                <div class="flex flex-wrap gap-3">
                    <button
                        @click="handleGenerateExternalApiToken(settings)"
                        class="px-4 py-2 text-sm font-medium text-white rounded-lg bg-violet-600 hover:bg-violet-700 transition-colors"
                    >
                        {{ t('systemSettings.externalApiGenerateToken') }}
                    </button>
                    <CopyButton
                        :value="settings.externalApi?.tokens?.[0]?.token || ''"
                        :label="t('systemSettings.externalApiCopyToken')"
                    />
                </div>
            </div>
        </div>

    </div>
</template>
