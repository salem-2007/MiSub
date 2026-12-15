<script setup>
    import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue';
    import { useRoute, useRouter } from 'vue-router';
    import { storeToRefs } from 'pinia';
    import GlassButton from '../components/glass/GlassButton.vue';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassSheet from '../components/glass/GlassSheet.vue';
    import ProfileLinks from '../components/features/ProfileLinks.vue';
    import Modal from '../components/forms/Modal.vue';
    import { useDataStore } from '../stores/useDataStore.js';
    import { useProfiles } from '../composables/useProfiles.js';
    import { useManualNodes } from '../composables/useManualNodes.js';
    import { confirmAction } from '../composables/useConfirm.js';
    import { useI18n } from '../i18n/index.js';
    import { resolveProfileFocus } from '../utils/dashboard-deeplink.js';
    import { isManualNodeEntry } from '../composables/manual-nodes/filters.js';

    /**
     * 订阅组页：卡片（名称/来源数/节点数/链接状态）+ 分步编辑抽屉。
     * 复制链接走统一 ProfileLinks 输出块（自适应最前）。
     */
    const { t } = useI18n();
    const route = useRoute();
    const router = useRouter();
    const dataStore = useDataStore();
    const { markDirty } = dataStore;
    const { subscriptions, settings } = storeToRefs(dataStore);
    const { manualNodes } = useManualNodes(markDirty);

    const {
        profiles, editingProfile, isNewProfile, showProfileModal, showDeleteProfilesModal,
        handleProfileToggle, handleAddProfile, handleEditProfile, handleSaveProfile,
        handleDeleteProfile, handleDeleteAllProfiles, filteredProfiles,
        searchQuery: profileSearchQuery,
    } = useProfiles(markDirty);

    const profilesSectionRef = ref(null);
    function applyFocusFromQuery() {
        if (!resolveProfileFocus(route.query?.focus)) return;
        profilesSectionRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    onMounted(applyFocusFromQuery);
    watch(() => route.query.focus, applyFocusFromQuery);
    watch(
        () => route.query.action,
        (action) => {
            if (action !== 'add') return;
            handleAddProfile();
            const query = { ...route.query };
            delete query.action;
            router.replace({ path: route.path, query }).catch(() => {});
        },
        { immediate: true }
    );

    const nodeCountById = computed(() => {
        const map = new Map();
        for (const item of subscriptions.value || []) {
            map.set(item.id, isManualNodeEntry(item) ? 1 : Number(item.nodeCount || 0));
        }
        return map;
    });
    function sourceCount(profile) {
        return (profile.subscriptions?.length || 0) + (profile.manualNodes?.length || 0) + (profile.subProfiles?.length || 0);
    }
    function approxNodes(profile) {
        let sum = 0;
        for (const id of [...(profile.subscriptions || []), ...(profile.manualNodes || [])]) {
            sum += nodeCountById.value.get(id) || 0;
        }
        return sum;
    }
    function linkReady(profile) {
        return Boolean(
            profile.links?.default ||
                profile.subscriptionUrl ||
                (settings.value?.profileToken && settings.value.profileToken !== 'auto')
        );
    }
    function onSave(profileData, options) {
        return handleSaveProfile(profileData, options);
    }
    async function deleteOne(profile) {
        const ok = await confirmAction({
            message: t('shell.core.confirmDelete', { count: 1 }),
            variant: 'danger',
        });
        if (ok) handleDeleteProfile(profile.id);
    }
    function move(profile, direction) {
        const from = profiles.value.findIndex((p) => p.id === profile.id);
        const to = from + direction;
        if (from < 0 || to < 0 || to >= profiles.value.length) return;
        const [item] = profiles.value.splice(from, 1);
        profiles.value.splice(to, 0, item);
        markDirty();
    }

    const ProfileModal = defineAsyncComponent(() => import('../components/modals/ProfileModal.vue'));
    const LogModal = defineAsyncComponent(() => import('../components/modals/LogModal.vue'));
    const NodePreviewModal = defineAsyncComponent(() => import('../components/modals/NodePreview/NodePreviewModal.vue'));
    const showLinks = ref(false);
    const linksProfile = ref(null);
    const showLog = ref(false);
    const logProfile = ref(null);
    const showPreview = ref(false);
    const previewProfile = ref(null);
    function openLinks(profile) { linksProfile.value = profile; showLinks.value = true; }
    function openLog(profile) { logProfile.value = profile; showLog.value = true; }
    function openPreview(profile) { previewProfile.value = profile; showPreview.value = true; }
</script>

<template>
    <div ref="profilesSectionRef" data-testid="profiles-section">
        <header class="profiles-head">
            <div>
                <h1>{{ t('shell.core.profilesTitle') }}</h1>
                <p>{{ t('shell.core.profilesSubtitle') }}</p>
            </div>
            <GlassButton variant="primary" icon="plus" @click="handleAddProfile">{{ t('shell.addProfile') }}</GlassButton>
        </header>

        <div class="profiles-search">
            <GlassIcon name="search" :size="17" />
            <input v-model="profileSearchQuery" class="field-input" :placeholder="t('shell.core.searchSourcesPlaceholder')" :aria-label="t('shell.core.searchSourcesPlaceholder')" />
        </div>

        <p v-if="filteredProfiles.length === 0" class="surface-card profiles-empty">{{ t('shell.quickNoProfiles') }}</p>
        <div v-else class="profiles-grid">
            <article v-for="profile in filteredProfiles" :key="profile.id" class="surface-card profile-card">
                <div class="profile-card-head">
                    <h2>{{ profile.name || profile.id }}</h2>
                    <span class="tag-chip" :class="linkReady(profile) ? 'tag-chip--success' : 'tag-chip--warning'">
                        {{ linkReady(profile) ? t('shell.core.profileLinkReady') : t('shell.core.profileLinkMissing') }}
                    </span>
                </div>
                <p class="profile-card-meta">
                    {{ t('shell.core.profileSources', { count: sourceCount(profile) }) }}
                    · {{ t('shell.core.profileNodes', { count: approxNodes(profile) }) }}
                    <template v-if="profile.enabled === false"> · {{ t('shell.core.pendingDisabled') }}</template>
                </p>
                <div class="profile-card-actions">
                    <GlassButton icon="copy" @click="openLinks(profile)">{{ t('shell.copyProfileLink') }}</GlassButton>
                    <GlassButton icon="sliders" @click="handleEditProfile(profile.id)">{{ t('shell.core.edit') }}</GlassButton>
                    <GlassButton icon="eye" @click="openPreview(profile)">{{ t('shell.core.previewNodes') }}</GlassButton>
                    <GlassButton icon="fileText" @click="openLog(profile)">{{ t('shell.dataLogs') }}</GlassButton>
                    <GlassButton @click="handleProfileToggle({ ...profile, enabled: profile.enabled === false })">
                        {{ profile.enabled === false ? t('shell.core.enable') : t('shell.core.disable') }}
                    </GlassButton>
                    <GlassButton :aria-label="t('actions.moveUp')" @click="move(profile, -1)">↑</GlassButton>
                    <GlassButton :aria-label="t('actions.moveDown')" @click="move(profile, 1)">↓</GlassButton>
                    <GlassButton variant="danger" icon="trash" @click="deleteOne(profile)">{{ t('shell.core.delete') }}</GlassButton>
                </div>
            </article>
        </div>

        <GlassSheet :show="showLinks" :title="linksProfile?.name || t('shell.core.stepOutput')" @update:show="showLinks = $event">
            <p class="field-hint">{{ t('shell.core.outputHint') }}</p>
            <ProfileLinks v-if="linksProfile" :profile="linksProfile" :token="settings?.profileToken || ''" />
        </GlassSheet>

        <ProfileModal
            v-if="showProfileModal"
            v-model:show="showProfileModal"
            :profile="editingProfile"
            :is-new="isNewProfile"
            :all-subscriptions="subscriptions"
            :all-manual-nodes="manualNodes"
            @save="onSave"
        />
        <LogModal :show="showLog" :filter-profile-id="logProfile?.id || ''" :filter-profile-name="logProfile?.name || ''" @update:show="showLog = $event" />
        <NodePreviewModal
            v-if="previewProfile"
            :show="showPreview"
            :subscription-id="null"
            :subscription-name="''"
            :subscription-url="''"
            :profile-id="previewProfile.id"
            :profile-name="previewProfile.name || ''"
            @update:show="showPreview = $event"
        />
        <Modal v-model:show="showDeleteProfilesModal" @confirm="handleDeleteAllProfiles">
            <template #title><h3>{{ t('profiles.deleteAllConfirmTitle') }}</h3></template>
            <template #body><p>{{ t('profiles.deleteAllConfirmBody') }}</p></template>
        </Modal>
    </div>
</template>

<style scoped>
    .profiles-head { display: flex; align-items: flex-end; justify-content: space-between; gap: var(--gap-stack); flex-wrap: wrap; margin-bottom: var(--head-gap); }
    .profiles-head h1 { font-size: var(--title-size); margin: 0; color: var(--text-1); }
    .profiles-head p { margin: 4px 0 0; color: var(--text-3); font-size: var(--subtitle-size); }
    .profiles-search { position: relative; margin-bottom: var(--gap-grid); max-width: var(--search-max); }
    .profiles-search svg { position: absolute; left: 13px; top: 50%; transform: translateY(-50%); color: var(--text-3); pointer-events: none; }
    .profiles-search .field-input { padding-left: 38px; border-radius: var(--radius-pill); }
    .profiles-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap-grid); }
    @media (min-width: 900px) { .profiles-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .profile-card { height: 100%; display: flex; flex-direction: column; padding: var(--card-pad); border-radius: var(--card-radius); min-width: 0; }
    .profile-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .profile-card-head h2 { font-size: var(--section-title-size); margin: 0; color: var(--text-1); overflow-wrap: anywhere; }
    .profile-card-meta { font-size: var(--caption-size); color: var(--text-3); margin: 8px 0 var(--gap-grid); }
    .profile-card-actions { display: flex; flex-wrap: wrap; gap: var(--gap-actions); margin-top: auto; }
    .profiles-empty { padding: var(--gap-public-section) var(--card-pad); text-align: center; color: var(--text-3); border-radius: var(--card-radius); }
</style>
