<script setup>
    import { computed, ref, watch } from 'vue';
    import { storeToRefs } from 'pinia';
    import GlassButton from '../components/glass/GlassButton.vue';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import OperatorChain from '../components/features/Operators/OperatorChain.vue';
    import { useDataStore } from '../stores/useDataStore.js';
    import { api } from '../lib/http.js';
    import { useI18n } from '../i18n/index.js';

    /**
     * 处理规则页：全局操作符竖向管线（拖拽/启停/展开编辑，组内复用同一组件）。
     * 测试运行：拉取所选订阅组当前节点，在前端按未保存链模拟 filter/dedup/sort
     * 的节点数变化与样例名，不保存。后端若提供 operators 预览接口可替换模拟。
     */
    const { t } = useI18n();
    const dataStore = useDataStore();
    const { settings, profiles } = storeToRefs(dataStore);

    const operators = ref([]);
    const saving = ref(false);
    const dirty = computed(
        () => JSON.stringify(operators.value) !== JSON.stringify(settings.value?.defaultOperators || [])
    );
    const enabledCount = computed(() => operators.value.filter((op) => op.enabled).length);

    // 记录上次与设置同步的快照：设置异步加载完成时（本地未改动）要能同步进来，
    // 不能用 dirty 判断——加载前 operators 为空、加载后与设置不等会被误判为本地改动。
    let lastSynced = JSON.stringify([]);
    watch(
        () => settings.value?.defaultOperators,
        (value) => {
            if (JSON.stringify(operators.value) === lastSynced) {
                operators.value = JSON.parse(JSON.stringify(value || []));
                lastSynced = JSON.stringify(operators.value);
            }
        },
        { immediate: true }
    );

    async function save() {
        saving.value = true;
        try {
            await dataStore.saveSettings({ defaultOperators: operators.value });
            lastSynced = JSON.stringify(operators.value);
        } catch {
            // saveSettings 已提示
        } finally {
            saving.value = false;
        }
    }
    function discard() {
        operators.value = JSON.parse(JSON.stringify(settings.value?.defaultOperators || []));
        lastSynced = JSON.stringify(operators.value);
    }

    const testProfileId = ref('');
    const testing = ref(false);
    const testError = ref('');
    const testResult = ref(null);
    const testableProfiles = computed(() => (profiles.value || []).filter((p) => p.enabled !== false));

    function simulate(nodes, chain) {
        let list = [...nodes];
        for (const op of chain) {
            if (!op.enabled) continue;
            const params = op.params || {};
            if (op.type === 'filter') {
                const include = params.include?.enabled ? params.include.rules || [] : [];
                const exclude = params.exclude?.enabled ? params.exclude.rules || [] : [];
                const protocols = params.protocols?.enabled ? params.protocols.values || [] : [];
                const regions = params.regions?.enabled ? params.regions.values || [] : [];
                list = list.filter((node) => {
                    const name = String(node.name || '');
                    if (include.length && !include.some((rule) => name.includes(rule?.keyword || rule))) return false;
                    if (exclude.some((rule) => name.includes(rule?.keyword || rule))) return false;
                    if (protocols.length && !protocols.includes(node.protocol)) return false;
                    if (regions.length && !regions.includes(node.region)) return false;
                    return true;
                });
            } else if (op.type === 'dedup') {
                const seen = new Set();
                list = list.filter((node) => {
                    const key = `${node.name || ''}|${node.server || node.host || ''}|${node.port || ''}`;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                });
            } else if (op.type === 'sort') {
                list = [...list].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
            }
            // rename/script 只改名不改数量，模拟中保持不变
        }
        return list;
    }

    async function testRun() {
        if (!testProfileId.value || testing.value) return;
        testing.value = true;
        testError.value = '';
        testResult.value = null;
        try {
            const data = await api.post('/api/subscription_nodes', {
                profileId: testProfileId.value,
                userAgent: 'MiSub-Node-Preview/1.0',
            });
            if (!data?.success) throw new Error(data?.error || data?.message || 'failed');
            const nodes = data.nodes || [];
            const after = simulate(nodes, operators.value);
            testResult.value = {
                before: nodes.length,
                after: after.length,
                sample: after.slice(0, 8).map((node) => node.name).filter(Boolean),
            };
        } catch (error) {
            testError.value = t('shell.core.testFailed', { message: error.message || '' });
        } finally {
            testing.value = false;
        }
    }
</script>

<template>
    <div>
        <header class="rules-head">
            <div>
                <h1>{{ t('shell.rulesTitle') }}</h1>
                <p>{{ t('shell.rulesSubtitle') }}</p>
            </div>
            <span class="tag-chip tag-chip--accent">{{ t('shell.core.rulesScopeGlobal') }}</span>
        </header>
        <p class="surface-card rules-note">
            {{ t('shell.core.rulesScopeHint') }}
            <span class="rules-count">{{ t('shell.core.operatorCount', { count: operators.length, enabled: enabledCount }) }}</span>
        </p>

        <div class="rules-layout">
            <section class="surface-card rules-panel">
                <OperatorChain v-model="operators" :legacy-data="settings?.defaultNodeTransform" />
            </section>
            <aside class="surface-card core-panel rules-test">
                <h2><GlassIcon name="play" :size="17" /> {{ t('shell.core.testRun') }}</h2>
                <p class="core-sub">{{ t('shell.core.testRunHint') }}</p>
                <p v-if="testableProfiles.length === 0" class="field-hint">{{ t('shell.core.testNoProfile') }}</p>
                <template v-else>
                    <label class="field-label" for="rules-test-profile">{{ t('shell.core.testSelectProfile') }}</label>
                    <select id="rules-test-profile" v-model="testProfileId" class="field-select">
                        <option value="">{{ t('shell.core.testSelectProfile') }}</option>
                        <option v-for="profile in testableProfiles" :key="profile.id" :value="profile.id">
                            {{ profile.name || profile.id }}
                        </option>
                    </select>
                    <GlassButton class="rules-test-btn" icon="play" :loading="testing" :disabled="!testProfileId" @click="testRun">
                        {{ t('shell.core.testRun') }}
                    </GlassButton>
                    <p v-if="testError" class="field-error" role="alert">{{ testError }}</p>
                    <div v-if="testResult" class="rules-test-result" aria-live="polite">
                        <p>
                            <span class="tag-chip">{{ t('shell.core.testBefore', { count: testResult.before }) }}</span>
                            <GlassIcon name="chevronRight" :size="15" />
                            <span class="tag-chip tag-chip--accent">{{ t('shell.core.testAfter', { count: testResult.after }) }}</span>
                        </p>
                        <p class="field-label">{{ t('shell.core.testSample') }}</p>
                        <ul class="rules-sample">
                            <li v-for="name in testResult.sample" :key="name">{{ name }}</li>
                        </ul>
                    </div>
                </template>
            </aside>
        </div>

        <div v-if="dirty" class="glass-regular rules-savebar" role="status">
            <span>{{ t('shell.core.unsaved') }}</span>
            <GlassButton @click="discard">{{ t('shell.core.discardChanges') }}</GlassButton>
            <GlassButton variant="primary" :loading="saving" @click="save">{{ t('shell.core.saveChanges') }}</GlassButton>
        </div>
    </div>
</template>

<style scoped>
    .rules-head { display: flex; align-items: flex-end; justify-content: space-between; gap: var(--gap-stack); flex-wrap: wrap; margin-bottom: var(--head-gap); }
    .rules-head h1 { font-size: var(--title-size); margin: 0; color: var(--text-1); }
    .rules-head p { margin: 4px 0 0; color: var(--text-3); font-size: var(--subtitle-size); }
    .rules-note { padding: 12px var(--card-pad-sm); border-radius: var(--inner-radius); color: var(--text-2); font-size: var(--body-size); margin: 0 0 var(--gap-grid); line-height: 1.6; }
    .rules-count { display: block; margin-top: 4px; font-size: var(--micro-size); color: var(--text-3); }
    .rules-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap-grid); align-items: start; }
    @media (min-width: 1024px) { .rules-layout { grid-template-columns: minmax(0, 3fr) minmax(280px, 2fr); } }
    .rules-panel { padding: var(--card-pad); border-radius: var(--card-radius); overflow-x: auto; min-width: 0; }
    .rules-test-btn { margin-top: var(--gap-grid); }
    .rules-test-result { margin-top: var(--gap-stack); }
    .rules-test-result p { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .rules-sample { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: var(--caption-size); color: var(--text-2); }
    .rules-savebar {
        position: sticky; bottom: calc(var(--mobile-nav-height) + var(--chrome-offset)); z-index: 20;
        display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
        margin-top: var(--gap-grid); padding: 10px 12px 10px 20px; border-radius: var(--radius-pill);
        font-size: var(--caption-size); color: var(--text-3);
    }
    .rules-savebar span { margin-right: auto; }
    @media (min-width: 1024px) { .rules-savebar { bottom: var(--gap-section); } }
</style>
