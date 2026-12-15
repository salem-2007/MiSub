<script setup>
    import { computed } from 'vue';
    import { useI18n } from '../../../../i18n/index.js';
    import SectionHeader from '../../SectionHeader.vue';

    const props = defineProps({ settings: { type: Object, required: true } });
    const { t } = useI18n();

    // 与 functions/modules/subscription/clash-enhance.js 的 TOGGLEABLE_GROUPS 一致
    const GROUPS = [
        '🎬 视频广告',
        '🎥 流媒体',
        '🍎 Apple',
        'Ⓜ️ Microsoft',
        '📲 Telegram',
        '🎧 Spotify',
        '🎮 游戏平台',
    ];

    const enhance = computed(() => {
        if (!props.settings.clashEnhance || typeof props.settings.clashEnhance !== 'object') {
            props.settings.clashEnhance = {
                enabled: false,
                groups: { enable: [], disable: [] },
                dnsPreset: '',
                chainGroups: [],
                listeners: [],
                customRules: { prepend: [], append: [] },
            };
        }
        const e = props.settings.clashEnhance;
        e.groups = e.groups || { enable: [], disable: [] };
        e.groups.enable = e.groups.enable || [];
        e.groups.disable = e.groups.disable || [];
        e.chainGroups = e.chainGroups || [];
        e.listeners = e.listeners || [];
        e.customRules = e.customRules || { prepend: [], append: [] };
        return e;
    });

    function toggleGroup(list, name, checked) {
        const arr = enhance.value.groups[list];
        const idx = arr.indexOf(name);
        if (checked && idx === -1) arr.push(name);
        if (!checked && idx !== -1) arr.splice(idx, 1);
    }
    const listText = (arr) => (arr || []).join(', ');
    function setList(obj, key, text) {
        obj[key] = String(text)
            .split(/[,，\n]/)
            .map((x) => x.trim())
            .filter(Boolean);
    }
    const rulesText = (key) => (enhance.value.customRules[key] || []).join('\n');
    function setRules(key, text) {
        enhance.value.customRules[key] = String(text)
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean);
    }
</script>

<template>
    <div class="rounded-xl border border-gray-100/80 bg-white/90 p-5 shadow-xs dark:border-white/10 dark:bg-gray-900/70">
        <SectionHeader
            :title="t('settings.clashEnhanceTitle')"
            :description="t('settings.clashEnhanceDesc')"
            tone="indigo"
        />
        <label class="check-row">
            <input v-model="enhance.enabled" type="checkbox" />
            {{ t('settings.clashEnhanceEnabled') }}
        </label>

        <div v-if="enhance.enabled" class="mt-5 space-y-6">
            <div class="grid grid-cols-1 gap-6 md:grid-cols-2">
                <fieldset>
                    <legend class="enhance-legend">{{ t('settings.clashEnhanceGroupsEnable') }}</legend>
                    <label v-for="g in GROUPS" :key="`en-${g}`" class="check-row">
                        <input
                            type="checkbox"
                            :checked="enhance.groups.enable.includes(g)"
                            @change="toggleGroup('enable', g, $event.target.checked)"
                        />
                        {{ g }}
                    </label>
                </fieldset>
                <fieldset>
                    <legend class="enhance-legend">{{ t('settings.clashEnhanceGroupsDisable') }}</legend>
                    <label v-for="g in GROUPS" :key="`dis-${g}`" class="check-row">
                        <input
                            type="checkbox"
                            :checked="enhance.groups.disable.includes(g)"
                            @change="toggleGroup('disable', g, $event.target.checked)"
                        />
                        {{ g }}
                    </label>
                </fieldset>
            </div>

            <div>
                <label class="enhance-legend" for="clash-dns-preset">
                    {{ t('settings.clashEnhanceDnsPreset') }}
                </label>
                <select id="clash-dns-preset" v-model="enhance.dnsPreset" class="enhance-input">
                    <option value="">{{ t('settings.clashEnhanceDnsDefault') }}</option>
                    <option value="doh-strict">{{ t('settings.clashEnhanceDnsStrict') }}</option>
                    <option value="minimal">{{ t('settings.clashEnhanceDnsMinimal') }}</option>
                </select>
            </div>

            <div>
                <h4 class="enhance-legend">{{ t('settings.clashEnhanceChain') }}</h4>
                <p class="enhance-hint">{{ t('settings.clashEnhanceChainHint') }}</p>
                <div v-for="(chain, i) in enhance.chainGroups" :key="i" class="enhance-row">
                    <input
                        v-model="chain.name"
                        class="enhance-input"
                        :placeholder="t('settings.clashEnhanceChainName')"
                    />
                    <input
                        class="enhance-input"
                        :placeholder="t('settings.clashEnhanceChainRelay')"
                        :value="listText(chain.relay)"
                        @change="setList(chain, 'relay', $event.target.value)"
                    />
                    <input
                        class="enhance-input"
                        :placeholder="t('settings.clashEnhanceChainTargets')"
                        :value="listText(chain.targets)"
                        @change="setList(chain, 'targets', $event.target.value)"
                    />
                    <select v-model="chain.type" class="enhance-input">
                        <option value="select">select</option>
                        <option value="url-test">url-test</option>
                        <option value="fallback">fallback</option>
                        <option value="load-balance">load-balance</option>
                    </select>
                    <button type="button" class="enhance-remove" @click="enhance.chainGroups.splice(i, 1)">
                        {{ t('settings.clashEnhanceRemove') }}
                    </button>
                </div>
                <button
                    type="button"
                    class="enhance-add"
                    @click="enhance.chainGroups.push({ name: '', relay: [], targets: [], type: 'select' })"
                >
                    + {{ t('settings.clashEnhanceAddChain') }}
                </button>
            </div>

            <div>
                <h4 class="enhance-legend">{{ t('settings.clashEnhanceListeners') }}</h4>
                <p class="enhance-hint">{{ t('settings.clashEnhanceListenersHint') }}</p>
                <div v-for="(item, i) in enhance.listeners" :key="i" class="enhance-row">
                    <input
                        v-model="item.target"
                        class="enhance-input"
                        :placeholder="t('settings.clashEnhanceListenerTarget')"
                    />
                    <input v-model.number="item.port" type="number" min="1024" max="65535" class="enhance-input" placeholder="18080" />
                    <button type="button" class="enhance-remove" @click="enhance.listeners.splice(i, 1)">
                        {{ t('settings.clashEnhanceRemove') }}
                    </button>
                </div>
                <button
                    type="button"
                    class="enhance-add"
                    @click="enhance.listeners.push({ target: '', port: 18080 })"
                >
                    + {{ t('settings.clashEnhanceAddListener') }}
                </button>
            </div>

            <div>
                <h4 class="enhance-legend">{{ t('settings.clashEnhanceCustomRules') }}</h4>
                <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <label class="block">
                        <span class="enhance-hint">{{ t('settings.clashEnhanceRulesPrepend') }}</span>
                        <textarea
                            class="enhance-input font-mono"
                            rows="3"
                            placeholder="DOMAIN-SUFFIX,example.org,DIRECT"
                            :value="rulesText('prepend')"
                            @change="setRules('prepend', $event.target.value)"
                        ></textarea>
                    </label>
                    <label class="block">
                        <span class="enhance-hint">{{ t('settings.clashEnhanceRulesAppend') }}</span>
                        <textarea
                            class="enhance-input font-mono"
                            rows="3"
                            placeholder="DOMAIN,late.example,DIRECT"
                            :value="rulesText('append')"
                            @change="setRules('append', $event.target.value)"
                        ></textarea>
                    </label>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
    .check-row {
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: 36px;
        font-size: 13px;
        color: var(--text-1);
        cursor: pointer;
    }
    .check-row input { width: 16px; height: 16px; accent-color: var(--text-1); }
    .enhance-legend {
        display: block;
        font-size: 13px;
        font-weight: 650;
        color: var(--text-1);
        margin-bottom: 6px;
    }
    .enhance-hint { display: block; font-size: 12px; color: var(--text-3); margin-bottom: 8px; }
    .enhance-input {
        width: 100%;
        min-height: 40px;
        padding: 8px 10px;
        border: 1px solid var(--border-standard);
        border-radius: var(--radius-sm);
        background: var(--surface-1);
        color: var(--text-1);
        font-size: 13px;
    }
    .enhance-row {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        margin-bottom: 8px;
    }
    .enhance-row .enhance-input { flex: 1 1 140px; width: auto; }
    .enhance-add,
    .enhance-remove {
        min-height: 40px;
        padding: 8px 14px;
        border: 1px solid var(--border-standard);
        border-radius: var(--radius-pill);
        background: var(--surface-1);
        color: var(--text-1);
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
    }
</style>
