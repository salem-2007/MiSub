<script setup>
    import { computed, ref } from 'vue';
    import GlassButton from '../../glass/GlassButton.vue';
    import GlassIcon from '../../glass/GlassIcon.vue';
    import BlacklistManager from './BlacklistManager.vue';
    import { useI18n } from '../../../i18n/index.js';
    import { testRealChecker } from '../../../lib/node-inspection-api.js';
    import {
        normalizeNodeInspectionSettings,
        realCheckerStatus,
    } from '../../../utils/node-inspection.js';

    /**
     * 设置「节点检测」独立分区：检测设置 / IP 风险 / 黑名单策略 / 真实检测服务
     * + 黑名单管理。读写 settings.nodeInspection，走设置页统一保存
     * （后端 mergeNodeInspectionSettings：密钥空值不覆盖、脱敏不回显）。
     */
    const props = defineProps({
        settings: { type: Object, required: true },
    });
    const { t } = useI18n();

    const ni = computed(() => {
        if (!props.settings.nodeInspection || typeof props.settings.nodeInspection !== 'object') {
            props.settings.nodeInspection = normalizeNodeInspectionSettings(null);
        }
        return props.settings.nodeInspection;
    });

    const cacheFields = [
        { key: 'dns', labelKey: 'inspection.cacheDns' },
        { key: 'ipIntel', labelKey: 'inspection.cacheIpIntel' },
        { key: 'exitIp', labelKey: 'inspection.cacheExit' },
        { key: 'latency', labelKey: 'inspection.cacheLatency' },
        { key: 'availability', labelKey: 'inspection.cacheAvailability' },
        { key: 'streaming', labelKey: 'inspection.cacheStreaming' },
    ];
    const weightFields = [
        { key: 'vpn', labelKey: 'inspection.weightVpn' },
        { key: 'proxy', labelKey: 'inspection.weightProxy' },
        { key: 'tor', labelKey: 'inspection.weightTor' },
        { key: 'abuse', labelKey: 'inspection.weightAbuse' },
        { key: 'datacenter', labelKey: 'inspection.weightDatacenter' },
        { key: 'blocklist', labelKey: 'inspection.weightBlocklist' },
    ];

    const realStatus = computed(() => realCheckerStatus(ni.value));
    const realStatusText = computed(() => {
        if (realStatus.value === 'configured') return t('inspection.statusConfigured');
        if (realStatus.value === 'not-configured') return t('inspection.statusNotConfigured');
        return t('inspection.statusDisabled');
    });

    const testing = ref(false);
    const testResult = ref(null);
    async function runConnectionTest() {
        if (testing.value) return;
        testing.value = true;
        testResult.value = null;
        try {
            const result = await testRealChecker({
                baseUrl: ni.value.realChecker.baseUrl?.trim() || '',
                apiKey: ni.value.realChecker.apiKey?.trim() || '',
            });
            if (!result.success) {
                testResult.value = {
                    ok: false,
                    text: t('inspection.testFailed', { detail: result.error || '' }),
                };
                return;
            }
            const data = result.data || {};
            if (data.configured === false) {
                testResult.value = { ok: false, text: t('inspection.testNotConfigured') };
            } else if (data.ok) {
                testResult.value = {
                    ok: true,
                    text: t('inspection.testOk', {
                        version: data.version ? ` · v${data.version}` : '',
                    }),
                };
            } else {
                testResult.value = {
                    ok: false,
                    text: t('inspection.testFailed', { detail: data.detail || '' }),
                };
            }
        } finally {
            testing.value = false;
        }
    }

    function keyPlaceholder(hasKey) {
        return hasKey
            ? t('inspection.keyPlaceholderConfigured')
            : t('inspection.keyPlaceholderMissing');
    }
    function keyStateText(hasKey, typed) {
        return hasKey || String(typed || '').trim()
            ? t('inspection.keyConfigured')
            : t('inspection.keyMissing');
    }
</script>

<template>
    <div class="ni-stack" data-testid="node-inspection-settings">
        <section class="surface-card core-panel">
            <h2><GlassIcon name="shield" :size="18" /> {{ t('inspection.title') }}</h2>
            <p class="core-sub">{{ t('inspection.subtitle') }}</p>

            <h3 class="ni-subtitle">{{ t('inspection.checkTitle') }}</h3>
            <p class="core-sub">{{ t('inspection.checkDesc') }}</p>
            <label class="check-row">
                <input v-model="ni.enabled" type="checkbox" />
                <span>
                    {{ t('inspection.enabled') }}
                    <small class="ni-hint">{{ t('inspection.enabledHint') }}</small>
                </span>
            </label>
            <label class="check-row">
                <input v-model="ni.realExitEnabled" type="checkbox" />
                <span>
                    {{ t('inspection.realExitEnabled') }}
                    <small class="ni-hint">{{ t('inspection.realExitHint') }}</small>
                </span>
            </label>
            <div class="ni-grid">
                <label class="field-label">
                    {{ t('inspection.interval') }}
                    <input
                        v-model.number="ni.defaultIntervalMinutes"
                        type="number"
                        min="5"
                        max="10080"
                        class="field-input"
                    />
                    <span class="field-hint">{{ t('inspection.intervalHint') }}</span>
                </label>
                <label class="field-label">
                    {{ t('inspection.concurrency') }}
                    <input
                        v-model.number="ni.concurrency"
                        type="number"
                        min="1"
                        max="20"
                        class="field-input"
                    />
                </label>
                <label class="field-label">
                    {{ t('inspection.failureThreshold') }}
                    <input
                        v-model.number="ni.failureThreshold"
                        type="number"
                        min="1"
                        max="10"
                        class="field-input"
                    />
                    <span class="field-hint">{{ t('inspection.failureThresholdHint') }}</span>
                </label>
                <label class="field-label">
                    {{ t('inspection.timeout') }}
                    <input
                        v-model.number="ni.timeoutMs"
                        type="number"
                        min="1000"
                        max="30000"
                        step="500"
                        class="field-input"
                    />
                </label>
            </div>
            <h4 class="ni-group-title">{{ t('inspection.cacheTitle') }}</h4>
            <p class="field-hint ni-group-hint">{{ t('inspection.cacheHint') }}</p>
            <div class="ni-grid ni-grid--3">
                <label v-for="field in cacheFields" :key="field.key" class="field-label">
                    {{ t(field.labelKey) }}
                    <input
                        v-model.number="ni.cacheTtlSeconds[field.key]"
                        type="number"
                        min="0"
                        max="604800"
                        class="field-input"
                    />
                </label>
            </div>
        </section>

        <section class="surface-card core-panel">
            <h2><GlassIcon name="globe" :size="18" /> {{ t('inspection.ipTitle') }}</h2>
            <p class="core-sub">{{ t('inspection.ipDesc') }}</p>
            <div class="ni-grid">
                <label class="field-label">
                    {{ t('inspection.primary') }}
                    <select v-model="ni.ipIntel.primary" class="field-select">
                        <option value="ipapi.is">ipapi.is</option>
                        <option value="ipinfo">IPinfo</option>
                        <option value="none">{{ t('inspection.providerNone') }}</option>
                    </select>
                </label>
                <label class="field-label">
                    {{ t('inspection.fallback') }}
                    <select v-model="ni.ipIntel.fallback" class="field-select">
                        <option value="ipapi.is">ipapi.is</option>
                        <option value="ipinfo">IPinfo</option>
                        <option value="none">{{ t('inspection.providerNone') }}</option>
                    </select>
                </label>
                <label class="field-label">
                    {{ t('inspection.ipapiKey') }}
                    <input
                        v-model="ni.ipIntel.ipapiIsApiKey"
                        type="password"
                        class="field-input ni-mono"
                        autocomplete="new-password"
                        :placeholder="keyPlaceholder(ni.ipIntel.hasIpapiIsApiKey)"
                    />
                    <span class="field-hint">
                        {{ keyStateText(ni.ipIntel.hasIpapiIsApiKey, ni.ipIntel.ipapiIsApiKey) }}
                    </span>
                </label>
                <label class="field-label">
                    {{ t('inspection.ipinfoToken') }}
                    <input
                        v-model="ni.ipIntel.ipinfoToken"
                        type="password"
                        class="field-input ni-mono"
                        autocomplete="new-password"
                        :placeholder="keyPlaceholder(ni.ipIntel.hasIpinfoToken)"
                    />
                    <span class="field-hint">
                        {{ keyStateText(ni.ipIntel.hasIpinfoToken, ni.ipIntel.ipinfoToken) }}
                    </span>
                </label>
            </div>
            <label class="check-row">
                <input v-model="ni.ipIntel.allowKeylessIpapiIs" type="checkbox" />
                <span>
                    {{ t('inspection.allowKeyless') }}
                    <small class="ni-hint">{{ t('inspection.allowKeylessHint') }}</small>
                </span>
            </label>
            <label class="check-row">
                <input v-model="ni.ipType.enabled" type="checkbox" />
                {{ t('inspection.ipTypeEnabled') }}
            </label>
            <label class="check-row">
                <input v-model="ni.regionMatch.enabled" type="checkbox" />
                <span>
                    {{ t('inspection.regionMatchEnabled') }}
                    <small class="ni-hint">{{ t('inspection.regionMatchHint') }}</small>
                </span>
            </label>
            <h4 class="ni-group-title">{{ t('inspection.riskWeights') }}</h4>
            <p class="field-hint ni-group-hint">{{ t('inspection.riskWeightsHint') }}</p>
            <div class="ni-grid ni-grid--3">
                <label v-for="field in weightFields" :key="field.key" class="field-label">
                    {{ t(field.labelKey) }}
                    <input
                        v-model.number="ni.risk.weights[field.key]"
                        type="number"
                        min="0"
                        max="100"
                        class="field-input"
                    />
                </label>
                <label class="field-label">
                    {{ t('inspection.goodMax') }}
                    <input
                        v-model.number="ni.risk.goodMax"
                        type="number"
                        min="0"
                        max="100"
                        class="field-input"
                    />
                </label>
                <label class="field-label">
                    {{ t('inspection.fairMax') }}
                    <input
                        v-model.number="ni.risk.fairMax"
                        type="number"
                        min="0"
                        max="100"
                        class="field-input"
                    />
                </label>
            </div>
        </section>

        <section class="surface-card core-panel">
            <h2><GlassIcon name="shield" :size="18" /> {{ t('inspection.blacklistTitle') }}</h2>
            <p class="core-sub">{{ t('inspection.blacklistDesc') }}</p>
            <label class="check-row">
                <input v-model="ni.blacklist.autoExcludeEnabled" type="checkbox" />
                <span>
                    {{ t('inspection.autoExclude') }}
                    <small class="ni-hint">{{ t('inspection.autoExcludeHint') }}</small>
                </span>
            </label>
            <div class="ni-grid">
                <label class="field-label">
                    {{ t('inspection.autoThreshold') }}
                    <input
                        v-model.number="ni.blacklist.autoExcludeFailureThreshold"
                        type="number"
                        min="1"
                        max="10"
                        class="field-input"
                        :disabled="!ni.blacklist.autoExcludeEnabled"
                    />
                </label>
                <label class="field-label">
                    {{ t('inspection.refreshPolicy') }}
                    <select v-model="ni.blacklist.defaultRefreshPolicy" class="field-select">
                        <option value="keep-excluded">{{ t('inspection.policyKeep') }}</option>
                        <option value="allow-reacquire">{{ t('inspection.policyReacquire') }}</option>
                        <option value="cleanup-stale">{{ t('inspection.policyCleanup') }}</option>
                    </select>
                    <span class="field-hint">{{ t('inspection.refreshPolicyHint') }}</span>
                </label>
                <label class="field-label">
                    {{ t('inspection.cleanupPolicy') }}
                    <select v-model="ni.blacklist.cleanupPolicy" class="field-select">
                        <option value="manual-confirm">{{ t('inspection.cleanupManual') }}</option>
                        <option value="never">{{ t('inspection.cleanupNever') }}</option>
                    </select>
                </label>
            </div>
            <label class="check-row">
                <input v-model="ni.blacklist.hideUnavailable" type="checkbox" />
                <span>
                    {{ t('inspection.hideUnavailable') }}
                    <small class="ni-hint">{{ t('inspection.hideUnavailableHint') }}</small>
                </span>
            </label>
        </section>

        <section class="surface-card core-panel">
            <h2><GlassIcon name="nodes" :size="18" /> {{ t('inspection.realTitle') }}</h2>
            <p class="core-sub">{{ t('inspection.realDesc') }}</p>
            <label class="check-row">
                <input v-model="ni.realChecker.enabled" type="checkbox" />
                {{ t('inspection.realEnabled') }}
            </label>
            <div class="ni-grid">
                <label class="field-label">
                    {{ t('inspection.realBaseUrl') }}
                    <input
                        v-model="ni.realChecker.baseUrl"
                        class="field-input ni-mono"
                        placeholder="https://checker.example.com"
                        autocomplete="off"
                    />
                </label>
                <label class="field-label">
                    {{ t('inspection.realApiKey') }}
                    <input
                        v-model="ni.realChecker.apiKey"
                        type="password"
                        class="field-input ni-mono"
                        autocomplete="new-password"
                        :placeholder="keyPlaceholder(ni.realChecker.hasApiKey)"
                    />
                    <span class="field-hint">
                        {{ keyStateText(ni.realChecker.hasApiKey, ni.realChecker.apiKey) }}
                    </span>
                </label>
                <label class="field-label">
                    {{ t('inspection.realTimeout') }}
                    <input
                        v-model.number="ni.realChecker.timeoutMs"
                        type="number"
                        min="3000"
                        max="120000"
                        step="1000"
                        class="field-input"
                    />
                </label>
                <div class="field-label">
                    {{ t('inspection.realStatus') }}
                    <p class="ni-status" :class="`ni-status--${realStatus}`">{{ realStatusText }}</p>
                </div>
            </div>
            <div class="ni-actions">
                <GlassButton icon="refresh" :loading="testing" @click="runConnectionTest">
                    {{ testing ? t('inspection.testing') : t('inspection.testConnection') }}
                </GlassButton>
                <p
                    v-if="testResult"
                    class="ni-test-result"
                    :class="{ 'ni-test-result--ok': testResult.ok }"
                    role="status"
                >
                    {{ testResult.text }}
                </p>
            </div>
        </section>

        <BlacklistManager />
    </div>
</template>

<style scoped>
    .ni-stack { display: flex; flex-direction: column; gap: var(--gap-section); min-width: 0; }
    .ni-subtitle { margin: 6px 0 4px; font-size: var(--body-size); color: var(--text-1); }
    .ni-group-title { margin: 16px 0 2px; font-size: var(--caption-size); font-weight: 700; color: var(--text-1); }
    .ni-group-hint { margin-bottom: 10px; }
    .ni-hint { display: block; color: var(--text-3); font-size: var(--micro-size); margin-top: 2px; line-height: 1.5; }
    .ni-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; margin: 10px 0; }
    @media (min-width: 720px) {
        .ni-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .ni-grid--3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }
    .ni-mono { font-family: var(--font-mono); font-size: 13px; }
    .ni-status { margin: 8px 0 0; font-size: var(--body-size); font-weight: 650; color: var(--text-3); }
    .ni-status--configured { color: var(--success); }
    .ni-status--not-configured { color: var(--warning); }
    .ni-actions { display: flex; align-items: center; gap: var(--gap-grid); flex-wrap: wrap; margin-top: 6px; }
    .ni-test-result { margin: 0; font-size: var(--caption-size); color: var(--danger); }
    .ni-test-result--ok { color: var(--success); }
</style>
