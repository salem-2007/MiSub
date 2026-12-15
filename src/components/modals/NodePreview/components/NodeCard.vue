<script setup>
    import { useI18n } from '../../../../i18n/index.js';
    import { maskHost } from '../../../nodes/node-intel.js';

    const { t } = useI18n();
    const props = defineProps({
        nodes: {
            type: Array,
            default: () => [],
        },
        copiedNodeId: {
            type: String,
            default: '',
        },
        parseNodeInfo: {
            type: Function,
            required: true,
        },
        getProtocolStyle: {
            type: Function,
            required: true,
        },
        // [New] Selection Mode Props
        selectionMode: {
            type: Boolean,
            default: false,
        },
        selectedUrls: {
            type: Set,
            default: () => new Set(),
        },
    });

    const emit = defineEmits(['copy', 'toggle-select']);

    const handleCardClick = (node) => {
        if (props.selectionMode) {
            emit('toggle-select', node.url);
        }
    };
</script>

<template>
    <div class="min-h-0 flex-1 overflow-y-auto">
        <!-- 移动端 Mini List-Card 视图 -->
        <div class="block space-y-3 lg:hidden">
            <div
                v-for="(node, index) in nodes"
                :key="`${node.url}_${index}`"
                @click="handleCardClick(node)"
                class="surface-card flex items-center justify-between gap-3 p-4 transition-all active:scale-[0.98]"
                :class="{
                    'ring-2 ring-[var(--accent)]':
                        selectionMode && selectedUrls.has(node.url),
                    'cursor-pointer': selectionMode,
                }"
            >
                <!-- 左侧：图标与信息 -->
                <div class="flex items-center gap-4 flex-1 min-w-0">
                    <!-- Selection Checkbox -->
                    <div v-if="selectionMode" class="flex-shrink-0">
                        <div
                            class="w-6 h-6 rounded-full border-2 flex items-center justify-center transition-all duration-300"
                            :class="
                                selectedUrls.has(node.url)
                                    ? 'bg-[var(--text-1)] border-[var(--text-1)]'
                                    : 'border-[var(--border-standard)]'
                            "
                        >
                            <svg
                                v-if="selectedUrls.has(node.url)"
                                class="w-3.5 h-3.5 text-white"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                            >
                                <path
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                    stroke-width="3"
                                    d="M5 13l4 4L19 7"
                                />
                            </svg>
                        </div>
                    </div>

                    <div class="flex flex-col min-w-0">
                        <h4 class="mb-1 truncate text-sm font-bold text-[var(--text-1)]">
                            {{ parseNodeInfo(node).name }}
                        </h4>
                        <div class="flex items-center gap-2">
                            <span
                                class="tag-chip shrink-0 uppercase"
                                :class="getProtocolStyle(parseNodeInfo(node).protocol)"
                            >
                                {{ parseNodeInfo(node).protocol }}
                            </span>
                            <span
                                class="min-w-0 truncate text-xs text-[var(--text-2)] font-mono"
                                :title="`${maskHost(parseNodeInfo(node).server)}:${parseNodeInfo(node).port}`"
                            >
                                {{ maskHost(parseNodeInfo(node).server) }}:{{ parseNodeInfo(node).port }}
                            </span>
                        </div>
                    </div>
                </div>

                <span v-if="node.latency != null" class="tag-chip shrink-0">{{ node.latency }}ms</span>
                <!-- 右侧：操作按钮 -->
                <button
                    v-if="!selectionMode"
                    @click.stop="emit('copy', node, node.url)"
                    class="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full bg-[var(--surface-hover)] text-[var(--text-2)] transition-all active:scale-95"
                    :class="{
                        'text-[var(--success)] bg-[var(--success-soft)]':
                            copiedNodeId === node.url,
                    }"
                    :aria-label="t('actions.copyNode')" :title="t('actions.copyNode')"
                >
                    <svg
                        v-if="copiedNodeId !== node.url"
                        class="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                    >
                        <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                        />
                    </svg>
                    <svg
                        v-else
                        class="w-4 h-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                    >
                        <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M5 13l4 4L19 7"
                        ></path>
                    </svg>
                </button>
            </div>
        </div>

        <!-- 桌面端 Bento Grid 卡片视图 -->
        <div class="hidden gap-4 p-4 lg:grid lg:grid-cols-2 xl:grid-cols-3">
            <div
                v-for="(node, index) in nodes"
                :key="`${node.url}_${index}`"
                @click="handleCardClick(node)"
                class="surface-card group relative p-5 transition-all"
                :class="[
                    selectionMode ? 'cursor-pointer' : '',
                    selectionMode && selectedUrls.has(node.url)
                        ? 'ring-2 ring-[var(--accent)]'
                        : 'hover:-translate-y-0.5',
                ]"
            >
                <!-- Selection Badge -->
                <div v-if="selectionMode" class="absolute top-4 right-4 animate-scale-in">
                    <div
                        class="w-6 h-6 rounded-full flex items-center justify-center transition-all"
                        :class="
                            selectedUrls.has(node.url)
                                ? 'bg-[var(--text-1)]'
                                : 'bg-[var(--surface-hover)]'
                        "
                    >
                        <svg
                            v-if="selectedUrls.has(node.url)"
                            class="w-3.5 h-3.5 text-white"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                        >
                            <path
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                stroke-width="3"
                                d="M5 13l4 4L19 7"
                            />
                        </svg>
                    </div>
                </div>

                <div class="flex flex-col h-full">
                    <!-- 节点名称和协议标签 -->
                    <div class="flex items-start justify-between gap-3 mb-4">
                        <div class="min-w-0 flex-1">
                            <h4
                                class="truncate text-base font-bold text-[var(--text-1)]"
                            >
                                {{ parseNodeInfo(node).name }}
                            </h4>
                            <div class="flex flex-wrap gap-2 mt-2">
                                <span
                                    class="tag-chip uppercase"
                                    :class="getProtocolStyle(parseNodeInfo(node).protocol)"
                                >
                                    {{ parseNodeInfo(node).protocol }}
                                </span>
                                <span
                                    class="tag-chip"
                                >
                                    {{ parseNodeInfo(node).region || t('nodePreview.unknownRegion') }}
                                </span>
                            </div>
                        </div>
                    </div>

                    <!-- 服务器信息 (Bento Style) -->
                    <div class="mt-auto border-t border-[var(--border-subtle)] pt-4">
                        <div class="flex items-center justify-between">
                            <div class="min-w-0">
                                <div
                                    class="field-label"
                                >
                                    {{ t('nodePreview.endpoint') }}
                                </div>
                                <div
                                    class="truncate text-xs font-mono text-[var(--text-2)]"
                                    :title="`${maskHost(parseNodeInfo(node).server)}:${parseNodeInfo(node).port}`"
                                >
                                    {{ maskHost(parseNodeInfo(node).server) }}:{{ parseNodeInfo(node).port }}
                                </div>
                            </div>

                            <!-- 复制按钮 (Floating when hovered, only in non-selection mode) -->
                            <button
                                v-if="!selectionMode"
                                @click.stop="emit('copy', node, node.url)"
                                class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--surface-hover)] text-[var(--text-2)] transition-all active:scale-95"
                                :class="{
                                    'bg-[var(--success-soft)] text-[var(--success)]':
                                        copiedNodeId === node.url,
                                }"
                                :aria-label="t('actions.copyNode')" :title="t('actions.copyNode')"
                            >
                                <svg
                                    v-if="copiedNodeId !== node.url"
                                    class="w-4 h-4"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                >
                                    <path
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                        stroke-width="2"
                                        d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                                    />
                                </svg>
                                <svg
                                    v-else
                                    class="w-4 h-4"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                >
                                    <path
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                        stroke-width="2"
                                        d="M5 13l4 4L19 7"
                                    />
                                </svg>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
    .animate-scale-in {
        animation: scaleIn 0.2s cubic-bezier(0.175, 0.885, 0.32, 1.275) forwards;
    }

    @keyframes scaleIn {
        from {
            opacity: 0;
            transform: scale(0.5);
        }
        to {
            opacity: 1;
            transform: scale(1);
        }
    }
</style>
