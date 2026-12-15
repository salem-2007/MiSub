<script setup>
    import SectionHeader from '../SectionHeader.vue';
    import { useI18n } from '../../../i18n/index.js';
    import { WARN_DEFAULTS } from '../../subscriptions/source-warn.js';

    const props = defineProps({
        settings: { type: Object, required: true },
    });
    const { t } = useI18n();

    // 旧数据可能没有预警字段：补默认值再绑定，避免输入框空白、保存时丢字段
    for (const [key, fallback] of Object.entries(WARN_DEFAULTS)) {
        if (!Number.isFinite(Number(props.settings[key]))) props.settings[key] = fallback;
    }

    const fields = [
        { key: 'warnTrafficPercent', labelKey: 'warn.trafficWarn', min: 1, max: 100 },
        { key: 'warnTrafficCriticalPercent', labelKey: 'warn.trafficCritical', min: 1, max: 100 },
        { key: 'warnExpireDays', labelKey: 'warn.expireWarn', min: 0, max: 365 },
        { key: 'warnExpireCriticalDays', labelKey: 'warn.expireCritical', min: 0, max: 365 },
    ];
</script>

<template>
    <div
        class="rounded-xl border border-gray-100/80 bg-white/90 p-5 shadow-sm dark:border-white/10 dark:bg-gray-900/70"
        data-testid="warn-threshold-card"
    >
        <SectionHeader :title="t('warn.title')" :description="t('warn.desc')" tone="amber">
            <template #icon>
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
                        d="M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"
                    />
                </svg>
            </template>
        </SectionHeader>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label v-for="field in fields" :key="field.key" class="field-label">
                {{ t(field.labelKey) }}
                <input
                    v-model.number="settings[field.key]"
                    type="number"
                    :min="field.min"
                    :max="field.max"
                    class="field-input"
                />
            </label>
        </div>
    </div>
</template>
