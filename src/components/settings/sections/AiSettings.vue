<script setup>
    import { computed } from 'vue';
    import GlassIcon from '../../glass/GlassIcon.vue';
    import { useI18n } from '../../../i18n/index.js';

    /**
     * AI 配置（独立设置子页）：settings.aiOps { enabled, baseUrl, apiKey, model }。
     * API Key 不回显：加载时已在 useSettingsLogic 中清空并标记 apiKeyConfigured，
     * 输入框置空保存表示不修改，填入新值才替换。
     */
    const props = defineProps({
        settings: { type: Object, required: true },
    });
    const { t } = useI18n();

    const aiOps = computed({
        get() {
            if (!props.settings.aiOps || typeof props.settings.aiOps !== 'object') {
                props.settings.aiOps = { enabled: false, baseUrl: '', apiKey: '', model: '' };
            }
            return props.settings.aiOps;
        },
        set(value) {
            props.settings.aiOps = value;
        },
    });
    const keyConfigured = computed(
        () => aiOps.value.apiKeyConfigured === true || aiOps.value.hasApiKey === true
    );
</script>

<template>
    <section class="surface-card core-panel">
        <h2><GlassIcon name="command" :size="18" /> {{ t('shell.core.aiTitle') }}</h2>
        <p class="core-sub">{{ t('shell.core.aiSubtitle') }}</p>
        <label class="check-row">
            <input v-model="aiOps.enabled" type="checkbox" />
            {{ t('shell.core.aiEnabled') }}
        </label>
        <div class="ai-form">
            <div>
                <label class="field-label" for="ai-base-url">{{ t('shell.core.aiBaseUrl') }}</label>
                <input
                    id="ai-base-url"
                    v-model="aiOps.baseUrl"
                    class="field-input ai-mono"
                    placeholder="https://api.openai.com/v1"
                    autocomplete="off"
                    :disabled="!aiOps.enabled"
                />
                <p class="field-hint">{{ t('shell.core.aiHint') }}</p>
            </div>
            <div>
                <label class="field-label" for="ai-model">{{ t('shell.core.aiModel') }}</label>
                <input
                    id="ai-model"
                    v-model="aiOps.model"
                    class="field-input ai-mono"
                    placeholder="gpt-4o-mini"
                    autocomplete="off"
                    :disabled="!aiOps.enabled"
                />
            </div>
            <div>
                <label class="field-label" for="ai-api-key">{{ t('shell.core.aiApiKey') }}</label>
                <input
                    id="ai-api-key"
                    v-model="aiOps.apiKey"
                    type="password"
                    class="field-input ai-mono"
                    :placeholder="t('shell.core.aiApiKeyPlaceholder')"
                    autocomplete="new-password"
                    :disabled="!aiOps.enabled"
                />
                <p class="field-hint">
                    {{ keyConfigured ? t('shell.core.aiApiKeyConfigured') : t('shell.core.aiApiKeyMissing') }}
                </p>
            </div>
        </div>
        <p class="ai-privacy"><GlassIcon name="shield" :size="16" /> {{ t('shell.core.aiPrivacy') }}</p>
    </section>
</template>

<style scoped>
    .ai-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; margin-top: 8px; }
    @media (min-width: 720px) { .ai-form { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .ai-mono { font-family: var(--font-mono); font-size: 13px; }
    .ai-privacy {
        display: flex; gap: 8px; align-items: flex-start; margin: 16px 0 0; padding: 12px 14px;
        border-radius: var(--radius-lg); background: var(--warning-soft); color: var(--warning);
        font-size: 13px; line-height: 1.6;
    }
    .ai-privacy svg { flex-shrink: 0; margin-top: 2px; }
</style>
