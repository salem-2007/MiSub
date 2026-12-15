<script setup>
    import { computed, nextTick, ref, watch } from 'vue';
    import { useRouter } from 'vue-router';
    import { storeToRefs } from 'pinia';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import { commandPageItems } from '../router/navigation.js';
    import { useDataStore } from '../stores/useDataStore.js';
    import { useToastStore } from '../stores/toast.js';
    import { useI18n } from '../i18n/index.js';
    import { copyTextToClipboard } from '../utils/clipboard.js';
    import { getProfileShareIdentifier } from '../utils/profile-link.js';
    import { isManualNodeEntry } from '../composables/manual-nodes/filters.js';
    import { applyRefraction } from '../composables/useGlass.js';

    const props = defineProps({ show: { type: Boolean, default: false } });
    const emit = defineEmits(['update:show']);
    const { t } = useI18n();
    const router = useRouter();
    const dataStore = useDataStore();
    const { subscriptions, profiles, settings } = storeToRefs(dataStore);
    const { showToast } = useToastStore();

    const query = ref('');
    const activeIndex = ref(0);
    const inputRef = ref(null);
    const panelRef = ref(null);
    let disposeRefraction = null;

    function close() {
        emit('update:show', false);
    }
    function go(path) {
        close();
        router.push(path).catch(() => {});
    }
    async function copyProfile(profile) {
        const token = settings.value?.profileToken || 'profiles';
        const link = `${window.location.origin}/${token}/${getProfileShareIdentifier(profile)}`;
        const ok = await copyTextToClipboard(link);
        showToast(ok ? t('shell.public.copied') : t('shell.public.copyFailed'), ok ? 'success' : 'error');
        close();
    }

    const groups = computed(() => {
        const q = query.value.trim().toLowerCase();
        const match = (text) => !q || String(text || '').toLowerCase().includes(q);

        const pages = commandPageItems()
            .map((item) => ({
                id: `page-${item.id}`,
                label: item.labelPrefixKey
                    ? `${t(item.labelPrefixKey)} · ${t(item.labelKey)}`
                    : t(item.labelKey),
                icon: item.icon,
                run: () => go(item.path),
            }))
            .filter((item) => match(item.label));

        const actions = [
            {
                id: 'action-add-sub',
                label: t('shell.addSubscription'),
                icon: 'plus',
                run: () => go('/sources?tab=subscriptions&action=add'),
            },
            {
                id: 'action-add-node',
                label: t('shell.core.addNode'),
                icon: 'nodes',
                run: () => go('/sources?tab=nodes&action=add'),
            },
            {
                id: 'action-bulk',
                label: t('shell.bulkImport'),
                icon: 'upload',
                run: () => go('/sources?tab=subscriptions&action=add'),
            },
            {
                id: 'action-add-profile',
                label: t('shell.addProfile'),
                icon: 'plus',
                run: () => go('/profiles?action=add'),
            },
        ].filter((item) => match(item.label));

        const subs = (subscriptions.value || []).filter((s) => !isManualNodeEntry(s));
        const nodes = (subscriptions.value || []).filter((s) => isManualNodeEntry(s));
        const subItems = subs
            .filter((s) => match(s.name))
            .slice(0, 8)
            .map((s) => ({
                id: `sub-${s.id}`,
                label: s.name || s.id,
                hint: s.nodeCount != null ? t('shell.public.nodesCount', { count: s.nodeCount }) : '',
                icon: 'subscriptions',
                run: () => go(`/sources?tab=subscriptions&focus=${s.id}`),
            }));
        const nodeItems = nodes
            .filter((n) => match(n.name))
            .slice(0, 8)
            .map((n) => ({
                id: `node-${n.id}`,
                label: n.name || n.id,
                icon: 'nodes',
                run: () => go(`/sources?tab=nodes&focus=${n.id}`),
            }));
        const profileItems = (profiles.value || [])
            .filter((p) => match(p.name))
            .slice(0, 8)
            .flatMap((p) => [
                {
                    id: `profile-${p.id}`,
                    label: p.name || p.id,
                    icon: 'profiles',
                    run: () => go('/profiles'),
                },
                {
                    id: `profile-copy-${p.id}`,
                    label: `${t('shell.copyProfileLink')} · ${p.name || p.id}`,
                    icon: 'copy',
                    run: () => copyProfile(p),
                },
            ]);

        return [
            { id: 'pages', label: t('shell.commandPages'), items: pages },
            { id: 'actions', label: t('shell.commandActions'), items: actions },
            { id: 'subs', label: t('shell.commandSubscriptions'), items: subItems },
            { id: 'nodes', label: t('shell.commandNodes'), items: nodeItems },
            { id: 'profiles', label: t('shell.commandProfiles'), items: profileItems },
        ].filter((group) => group.items.length > 0);
    });

    const flatItems = computed(() => groups.value.flatMap((g) => g.items));

    watch(
        () => props.show,
        async (open) => {
            if (open) {
                query.value = '';
                activeIndex.value = 0;
                await nextTick();
                inputRef.value?.focus();
                if (panelRef.value) disposeRefraction = applyRefraction(panelRef.value, { blur: 10 });
            } else {
                disposeRefraction?.();
                disposeRefraction = null;
            }
        }
    );
    watch(query, () => {
        activeIndex.value = 0;
    });

    function onKeydown(event) {
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
        } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            activeIndex.value = Math.min(activeIndex.value + 1, flatItems.value.length - 1);
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            activeIndex.value = Math.max(activeIndex.value - 1, 0);
        } else if (event.key === 'Enter') {
            event.preventDefault();
            flatItems.value[activeIndex.value]?.run();
        }
    }
    const flatIndex = (group, item) =>
        groups.value
            .slice(0, groups.value.indexOf(group))
            .reduce((sum, g) => sum + g.items.length, 0) + group.items.indexOf(item);
</script>

<template>
    <Teleport to="body">
        <Transition name="command-pop">
            <div v-if="show" class="command-root" role="dialog" aria-modal="true" :aria-label="t('shell.commandTitle')">
                <button class="command-scrim" :aria-label="t('common.close')" @click="close"></button>
                <div ref="panelRef" class="glass-thick glass-specular command-panel">
                    <div class="command-search">
                        <GlassIcon name="search" :size="19" />
                        <input
                            ref="inputRef"
                            v-model="query"
                            type="search"
                            :placeholder="t('shell.searchPlaceholder')"
                            :aria-label="t('shell.searchPlaceholder')"
                            autocomplete="off"
                            @keydown="onKeydown"
                        />
                        <kbd>Esc</kbd>
                    </div>
                    <div class="command-list" role="listbox" :aria-label="t('shell.commandTitle')">
                        <p v-if="flatItems.length === 0" class="command-empty">
                            {{ t('shell.commandNoResults') }}
                        </p>
                        <template v-for="group in groups" :key="group.id">
                            <p class="command-group-label">{{ group.label }}</p>
                            <button
                                v-for="item in group.items"
                                :key="item.id"
                                type="button"
                                role="option"
                                :aria-selected="flatIndex(group, item) === activeIndex"
                                class="command-item"
                                :class="{ 'command-item--active': flatIndex(group, item) === activeIndex }"
                                @mouseenter="activeIndex = flatIndex(group, item)"
                                @click="item.run()"
                            >
                                <GlassIcon :name="item.icon" :size="17" />
                                <span class="command-item-label">{{ item.label }}</span>
                                <span v-if="item.hint" class="command-item-hint">{{ item.hint }}</span>
                            </button>
                        </template>
                    </div>
                </div>
            </div>
        </Transition>
    </Teleport>
</template>

<style scoped>
    .command-root {
        position: fixed;
        inset: 0;
        z-index: var(--z-command);
        display: flex;
        justify-content: center;
        align-items: flex-start;
        padding: max(10dvh, 24px) var(--page-gutter) 24px;
    }
    .command-scrim {
        position: absolute;
        inset: 0;
        background: rgba(10, 10, 14, 0.32);
        border: 0;
        cursor: pointer;
    }
    .command-panel {
        position: relative;
        width: min(620px, 100%);
        border-radius: var(--card-radius);
        overflow: hidden;
        display: flex;
        flex-direction: column;
        max-height: min(72dvh, 640px);
    }
    .command-search {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px var(--card-pad);
        border-bottom: 1px solid var(--border-subtle);
        color: var(--text-3);
    }
    .command-search input {
        flex: 1;
        min-width: 0;
        min-height: var(--control-h);
        border: 0;
        background: transparent;
        color: var(--text-1);
        font-size: 16px;
        outline: none;
    }
    .command-search kbd {
        font-family: var(--font-mono);
        font-size: 11px;
        color: var(--text-3);
        border: 1px solid var(--border-standard);
        border-radius: 6px;
        padding: 2px 6px;
    }
    .command-list {
        overflow-y: auto;
        padding: 8px;
        overscroll-behavior: contain;
    }
    .command-group-label {
        font-size: var(--label-size);
        font-weight: 650;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--text-3);
        padding: 10px 12px 4px;
        margin: 0;
    }
    .command-item {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        min-height: var(--control-h);
        padding: 10px 12px;
        border: 0;
        border-radius: var(--item-radius);
        background: transparent;
        color: var(--text-1);
        font-size: var(--body-size);
        text-align: left;
        cursor: pointer;
    }
    .command-item--active {
        background: var(--surface-hover);
    }
    .command-item-label {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .command-item-hint {
        color: var(--text-3);
        font-size: var(--micro-size);
        flex-shrink: 0;
    }
    .command-empty {
        text-align: center;
        color: var(--text-3);
        padding: 28px var(--card-pad-sm);
        margin: 0;
        font-size: var(--body-size);
    }
    /* 命令面板为高频键盘触发（Cmd/Ctrl+K）：不加动画，立即出现/消失（Emil） */
    .command-pop-enter-active,
    .command-pop-leave-active,
    .command-pop-enter-active .command-panel,
    .command-pop-leave-active .command-panel {
        transition: none;
    }
    @media (prefers-reduced-motion: reduce) {
        .command-pop-enter-active .command-panel,
        .command-pop-leave-active .command-panel {
            transition: none;
        }
        .command-pop-enter-from .command-panel,
        .command-pop-leave-to .command-panel {
            transform: none;
        }
    }
</style>
