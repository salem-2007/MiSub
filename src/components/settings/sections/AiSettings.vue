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
    const headerRows = computed({
        get() {
            if (!aiOps.value.headers || typeof aiOps.value.headers !== 'object') aiOps.value.headers = {};
            return Object.entries(aiOps.value.headers).map(([name, value]) => ({ name, value }));
        },
        set(rows) {
            aiOps.value.headers = Object.fromEntries(
                rows.filter((r) => r.name.trim()).map((r) => [r.name.trim(), r.value])
            );
        },
    });
    function updateHeader(index, field, value) {
        const rows = headerRows.value.map((r) => ({ ...r }));
        rows[index][field] = value;
        headerRows.value = rows;
    }
    function addHeader() {
        headerRows.value = [...headerRows.value, { name: '', value: '' }];
    }
    function removeHeader(index) {
        headerRows.value = headerRows.value.filter((_, i) => i !== index);
    }
    const isSensitive = (name) => /(key|token|secret|auth|cookie|password)/i.test(name || '');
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
        <div class="ai-headers">
            <span class="field-label">{{ t('shell.core.aiHeaders') }}</span>
            <p class="field-hint">{{ t('shell.core.aiHeadersHint') }}</p>
            <div v-for="(row, index) in headerRows" :key="index" class="ai-header-row">
                <input
                    class="field-input ai-mono"
                    :value="row.name"
                    :placeholder="t('shell.core.aiHeaderName')"
                    autocomplete="off"
                    :disabled="!aiOps.enabled"
                    @input="updateHeader(index, 'name', $event.target.value)"
                />
                <input
                    class="field-input ai-mono"
                    :type="isSensitive(row.name) ? 'password' : 'text'"
                    :value="row.value"
                    :placeholder="t('shell.core.aiHeaderValue')"
                    autocomplete="off"
                    :disabled="!aiOps.enabled"
                    @input="updateHeader(index, 'value', $event.target.value)"
                />
                <button type="button" class="ai-header-remove" :disabled="!aiOps.enabled" @click="removeHeader(index)">
                    {{ t('shell.core.aiHeaderRemove') }}
                </button>
            </div>
            <button type="button" class="ai-header-add" :disabled="!aiOps.enabled" @click="addHeader">
                + {{ t('shell.core.aiHeaderAdd') }}
            </button>
        </div>
        <p class="ai-privacy"><GlassIcon name="shield" :size="16" /> {{ t('shell.core.aiPrivacy') }}</p>
    </section>
</template>

<style scoped>
    .ai-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; margin-top: 8px; }
    @media (min-width: 720px) { .ai-form { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .ai-mono { font-family: var(--font-mono); font-size: 13px; }
    .ai-headers { margin-top: 16px; display: grid; gap: 8px; }
    .ai-header-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto; gap: 8px; align-items: center; }
    .ai-header-add, .ai-header-remove {
        min-height: 44px; padding: 8px 14px; border-radius: 999px; cursor: pointer;
        border: 1px solid var(--border-subtle); background: transparent; color: var(--text-2); font-size: 13px; font-weight: 600;
    }
    .ai-header-add { justify-self: start; }
    .ai-header-add:disabled, .ai-header-remove:disabled { opacity: 0.5; cursor: default; }
    .ai-privacy {
        display: flex; gap: 8px; align-items: flex-start; margin: 16px 0 0; padding: 12px 14px;
        border-radius: var(--radius-lg); background: var(--warning-soft); color: var(--warning);
        font-size: 13px; line-height: 1.6;
    }
    .ai-privacy svg { flex-shrink: 0; margin-top: 2px; }
</style>
