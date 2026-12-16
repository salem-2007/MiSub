<script setup>
    import { computed, watch } from 'vue';
    import Switch from '../../ui/Switch.vue';
    import { useI18n } from '../../../i18n/index.js';

    const props = defineProps({
        settings: {
            type: Object,
            required: true,
        },
    });
    const { t } = useI18n();

    const defaultExtras = {
        starPromptEnabled: true,
        visitCounterEnabled: true,
    };
    const ensureExtras = () => {
        if (!props.settings.publicPageExtras) {
            props.settings.publicPageExtras = { ...defaultExtras };
        }
        // 旧数据可能带已移除的字段，保存前剔除
        for (const key of Object.keys(props.settings.publicPageExtras)) {
            if (!(key in defaultExtras)) delete props.settings.publicPageExtras[key];
        }
    };
    ensureExtras();
    watch(
        () => props.settings.publicPageExtras,
        (val) => {
            if (!val) ensureExtras();
        }
    );
    const extras = computed(() => props.settings.publicPageExtras || defaultExtras);

    const rows = [
        {
            key: 'starPromptEnabled',
            labelKey: 'settings.publicExtrasStar',
            descKey: 'settings.publicExtrasStarDesc',
        },
        {
            key: 'visitCounterEnabled',
            labelKey: 'settings.publicExtrasVisit',
            descKey: 'settings.publicExtrasVisitDesc',
        },
    ];
</script>

<template>
    <div
        class="rounded-xl border border-gray-100/80 bg-white/90 p-5 shadow-sm dark:border-white/10 dark:bg-gray-900/70"
    >
        <div class="mb-5 space-y-1">
            <h3 class="text-base font-semibold text-gray-900 dark:text-white">
                {{ t('settings.publicExtrasTitle') }}
            </h3>
            <p class="text-sm text-gray-500 dark:text-gray-400">
                {{ t('settings.publicExtrasDesc') }}
            </p>
        </div>
        <div class="grid grid-cols-1 gap-4">
            <div
                v-for="row in rows"
                :key="row.key"
                class="flex items-center justify-between gap-4 rounded-xl border border-gray-100 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-900/50"
            >
                <div>
                    <p class="text-sm font-medium text-gray-900 dark:text-gray-200">
                        {{ t(row.labelKey) }}
                    </p>
                    <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                        {{ t(row.descKey) }}
                    </p>
                </div>
                <Switch v-model="extras[row.key]" />
            </div>
        </div>
    </div>
</template>
