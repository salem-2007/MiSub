<script setup>
    import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
    import { Motion, useReducedMotion } from 'motion-v';
    import QRCode from 'qrcode';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassButton from '../components/glass/GlassButton.vue';
    import LiveGlassCard from '../components/glass/LiveGlassCard.vue';
    import MaskedHeading from '../components/MaskedHeading.vue';
    import { api } from '../lib/http.js';
    import { useToastStore } from '../stores/toast.js';
    import { hasStoredLocale, useI18n } from '../i18n/index.js';
    import { copyTextToClipboard } from '../utils/clipboard.js';
    import { parseCustomPageSource } from '../utils/custom-page-source.js';
    import { formatBytes } from '../lib/utils.js';
    import {
        PLATFORM_LABELS,
        availablePlatforms,
        countClients,
        detectPlatform,
        filterClients,
    } from '../utils/platform.js';

    /**
     * 公开页（推翻重做，简洁色 Liquid Glass）。
     * 后端不再下发裸 profileToken，链接全部由服务端拼好：
     * - profile.links: { default, clash, singbox, surge, loon, quanx, egern, base64, v2ray, shadowrocket }
     * - profile.subscriptionUrl（自适应链接，与 links.default 同义）
     * 前端不自拼链接；某客户端键缺失时回落 links.default。
     */
    const AnnouncementCard = defineAsyncComponent(
        () => import('../components/features/AnnouncementCard.vue')
    );
    const GuestbookModal = defineAsyncComponent(
        () => import('../components/modals/GuestbookModal.vue')
    );
    const CustomPublicRenderer = defineAsyncComponent(
        () => import('../components/public/CustomPublicRenderer.vue')
    );

    const { t, locale, setLocale } = useI18n();

    /*
     * 首页动画（motion.dev 手法，motion-v 实现）：大标题逐词遮罩升起
     * （MaskedHeading）、副题/操作/搜索错峰弹簧入场、卡片与段落滚动触发
     * 平滑显现（while-in-view once）。只动 transform/opacity；
     * prefers-reduced-motion 时 initial 即终态、直接显现。
     */
    const reduceMotion = useReducedMotion();
    const spring = { type: 'spring', stiffness: 200, damping: 26, mass: 0.9 };
    const fadeUp = (delay = 0) => ({
        initial: reduceMotion.value ? { opacity: 1, y: 0 } : { opacity: 0, y: 16 },
        animate: { opacity: 1, y: 0 },
        transition: { ...spring, delay: reduceMotion.value ? 0 : delay },
    });
    const inView = (i = 0) => ({
        // 初始不透明：滚动动画未触发/无 JS 观察时内容也可见，不长期空白
        initial: reduceMotion.value ? { opacity: 1, y: 0 } : { opacity: 1, y: 16 },
        whileInView: { opacity: 1, y: 0 },
        viewport: { once: true, margin: '0px 0px 120px 0px' },
        transition: { ...spring, delay: reduceMotion.value ? 0 : Math.min(i, 5) * 0.06 },
    });
    const { showToast } = useToastStore();

    const profiles = ref([]);
    const config = ref({});
    const clients = ref([]);
    const loading = ref(true);
    const error = ref('');
    const search = ref('');
    const selectedClient = ref({});
    const qrExpanded = ref(new Set());
    const qrCanvases = ref({});
    const showGuestbook = ref(false);
    const guestbookMessages = ref([]);
    const guestbookLoading = ref(false);
    const guestbookError = ref(false);
    // 客户端平台筛选：按 UA 识别当前平台，默认只展示该平台前 4 个
    const detectedPlatform = ref(null);
    const platformFilter = ref('all');
    const clientsExpanded = ref(false);
    // 复制反馈：按钮/卡片内联状态 + 三步提示推进（成功后第一步完成、第二步高亮）
    const copyFeedback = ref(null); // { id, status: 'success' | 'error' }
    const copyStepState = ref('idle'); // idle | copied | error
    let copyFeedbackTimer = null;

    const CLIENTS = [
        { id: 'default', labelKey: 'shell.public.adaptive' },
        { id: 'clash', label: 'Clash' },
        { id: 'singbox', label: 'Sing-Box' },
        { id: 'surge', label: 'Surge' },
        { id: 'loon', label: 'Loon' },
        { id: 'quanx', label: 'QuanX' },
        { id: 'egern', label: 'Egern' },
        { id: 'base64', label: 'Base64' },
        { id: 'v2ray', label: 'V2rayN' },
        { id: 'shadowrocket', label: 'Shadowrocket' },
    ];

    const announcement = computed(() => config.value.announcement);
    const guestbookConfig = computed(() => config.value.guestbook || {});
    // 未配置时默认开启；只有管理员显式关闭（enabled === false）才隐藏评论区
    const guestbookEnabled = computed(() => guestbookConfig.value.enabled !== false);
    const customPageConfig = computed(() => config.value.customPage || {});
    // Hero 两段标题（设置>公开页 heroTitle1/heroTitle2）合并为一行展示，
    // 不能只取 title1 把用户填的第二段丢掉。
    const heroTitle = computed(() => {
        const parts = [
            config.value.hero?.title1 || config.value.heroTitle1,
            config.value.hero?.title2 || config.value.heroTitle2,
        ].filter((part) => typeof part === 'string' && part.trim());
        return parts.length > 0 ? parts.join(' ') : t('publicProfiles.heroTitle1');
    });
    const heroLine = computed(
        () => config.value.hero?.description || config.value.heroDescription || t('shell.public.heroLine')
    );
    const firstProfile = computed(() => profiles.value[0] || null);
    // 单组：Hero 预览卡即唯一完整操作卡，下方不再重复同一张卡；多组：Hero 只摘要
    const isSingleProfile = computed(() => profiles.value.length === 1);
    const totalNodes = computed(() =>
        profiles.value.reduce((sum, p) => sum + (Number(p.nodeCount) || 0), 0)
    );
    // 更新状态只在 Hero 左栏 chips 展示一处（所有订阅组里最近的一次）
    const latestUpdatedLabel = computed(() => {
        let latest = 0;
        for (const profile of profiles.value) {
            const time = new Date(profile.updatedAt || profile.lastUpdate || profile.updated_at || 0).getTime();
            if (Number.isFinite(time) && time > latest) latest = time;
        }
        if (!latest) return '';
        return t('shell.public.publicLatestUpdated', {
            time: new Date(latest).toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            }),
        });
    });
    // Hero 右侧预览卡：只露链接域名，完整链接（含 token）不进 DOM 文本
    const heroLinkHost = computed(() => {
        const link = firstProfile.value ? baseLink(firstProfile.value) : '';
        try {
            return link ? new URL(link).host : '';
        } catch {
            return '';
        }
    });
    // Hero 常驻二维码：用 dataURL <img> 渲染（不依赖 canvas 挂载时机），
    // 随所选客户端链接变化；无链接/生成失败时显示占位说明，不留白框。
    const heroQrDataUrl = ref('');
    const heroQrFailed = ref(false);
    watch(
        () => (firstProfile.value ? linkFor(firstProfile.value) : ''),
        async (link) => {
            heroQrDataUrl.value = '';
            heroQrFailed.value = false;
            if (!link) return;
            try {
                heroQrDataUrl.value = await QRCode.toDataURL(link, {
                    width: 224,
                    margin: 1,
                    color: { dark: '#101014', light: '#ffffff' },
                });
            } catch {
                heroQrFailed.value = true;
            }
        },
        { immediate: true }
    );
    function scrollToFaq() {
        document.getElementById('public-faq')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    function scrollToProfiles() {
        document.getElementById('public-profiles')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    const clientPlatforms = computed(() => availablePlatforms(clients.value));
    // iOS 主要客户端固定保留这四个（在架时优先展示，顺序即此）
    const IOS_PRIMARY_CLIENT_IDS = ['shadowrocket', 'hiddify', 'stash', 'loon'];
    const visibleClients = computed(() => {
        const list = filterClients(
            clients.value,
            platformFilter.value,
            detectedPlatform.value,
            true
        );
        if (platformFilter.value !== 'ios') {
            return clientsExpanded.value ? list : list.slice(0, 4);
        }
        const primary = IOS_PRIMARY_CLIENT_IDS.map((id) =>
            list.find(
                (c) =>
                    c.id === id ||
                    String(c.name || '').toLowerCase().replace(/[\s-]/g, '') === id
            )
        ).filter(Boolean);
        const rest = list.filter((c) => !primary.includes(c));
        const ordered = [...primary, ...rest];
        return clientsExpanded.value ? ordered : ordered.slice(0, 4);
    });
    const filteredClientCount = computed(() => countClients(clients.value, platformFilter.value));
    function selectPlatform(platform) {
        platformFilter.value = platform;
        clientsExpanded.value = false;
    }
    function showOtherPlatforms() {
        platformFilter.value = 'all';
        clientsExpanded.value = true;
    }
    /*
     * 推荐只标真正推荐的 1-2 个：按当前查看的平台（筛选平台优先，
     * 否则识别到的当前平台）从精选名单里取在架的前两个；
     * 平台标签只提示「当前平台」，不再整类标推荐。
     */
    const RECOMMENDED_BY_PLATFORM = {
        ios: ['shadowrocket', 'loon'],
        android: ['v2rayng', 'flclash'],
        windows: ['clash-verge-rev', 'v2rayn'],
        macos: ['clash-verge-rev', 'clash-party'],
        linux: ['clash-verge-rev', 'flclash'],
        HarmonyOS: ['clashmi', 'karing'],
    };
    const recommendedClientIds = computed(() => {
        const platform =
            platformFilter.value !== 'all' ? platformFilter.value : detectedPlatform.value;
        const pool = platform
            ? clients.value.filter((c) => (c.platforms || []).includes(platform))
            : clients.value;
        const preferred = (platform && RECOMMENDED_BY_PLATFORM[platform]) || [
            'clash-verge-rev',
            'shadowrocket',
        ];
        const picked = [];
        for (const id of preferred) {
            const hit = pool.find(
                (c) => c.id === id || String(c.name || '').toLowerCase().replace(/[\s-]/g, '') === id.replace(/-/g, '')
            );
            if (hit && !picked.includes(hit)) picked.push(hit);
            if (picked.length >= 2) break;
        }
        // 精选名单都不在架时，退而标当前列表前两个，仍不超过 2 个
        if (picked.length === 0) picked.push(...pool.slice(0, 2));
        return new Set(picked.map((c) => c.id || c.name));
    });
    const clientsShowingLabel = computed(() => {
        const shown = visibleClients.value.length;
        const count = filteredClientCount.value;
        if (platformFilter.value === 'all') {
            return t('shell.public.publicClientsShowingAll', { shown, count });
        }
        return t('shell.public.publicClientsShowingPlatform', {
            platform: PLATFORM_LABELS[platformFilter.value] || platformFilter.value,
            shown,
            count,
        });
    });
    const clientsExpandLabel = computed(() => {
        const count = filteredClientCount.value;
        const hidden = count - visibleClients.value.length;
        if (clientsExpanded.value) {
            return t('shell.public.publicCollapseClients', { count: Math.min(4, count) });
        }
        if (platformFilter.value === 'all') {
            return t('shell.public.publicExpandAllClients', { count, hidden });
        }
        return t('shell.public.publicExpandPlatformClients', {
            platform: PLATFORM_LABELS[platformFilter.value] || platformFilter.value,
            hidden,
            count,
        });
    });
    const hasOtherPlatformClients = computed(
        () =>
            detectedPlatform.value &&
            platformFilter.value === detectedPlatform.value &&
            clients.value.some((c) => !(c.platforms || []).includes(detectedPlatform.value))
    );
    const filteredProfiles = computed(() => {
        const q = search.value.trim().toLowerCase();
        if (!q) return profiles.value;
        return profiles.value.filter((p) =>
            `${p.name || ''} ${p.description || ''}`.toLowerCase().includes(q)
        );
    });

    function baseLink(profile) {
        const links = profile.links || {};
        return links.default || profile.subscriptionUrl || profile.link || profile.url || profile.shareUrl || '';
    }
    function clientOf(profile) {
        return selectedClient.value[profile.id] || 'default';
    }
    function linkFor(profile) {
        const links = profile.links || {};
        return links[clientOf(profile)] || baseLink(profile);
    }

    async function copyLink(profile) {
        const link = linkFor(profile);
        const ok = link ? await copyTextToClipboard(link) : false;
        copyFeedback.value = { id: profile.id, status: ok ? 'success' : 'error' };
        copyStepState.value = ok ? 'copied' : 'error';
        clearTimeout(copyFeedbackTimer);
        // 按钮上的「已复制」几秒后恢复，三步提示的完成状态保留
        copyFeedbackTimer = setTimeout(() => {
            copyFeedback.value = null;
        }, 6000);
        showToast(
            ok ? t('shell.public.publicCopySuccessNext') : t('shell.public.publicCopyErrorDetail'),
            ok ? 'success' : 'error'
        );
    }
    function copyButtonState(profile) {
        return copyFeedback.value?.id === profile.id ? copyFeedback.value.status : null;
    }

    function importLink(profile) {
        const link = linkFor(profile);
        if (!link) return;
        const name = encodeURIComponent(profile.name || 'MiSub');
        const url = encodeURIComponent(link);
        const schemes = {
            clash: `clash://install-config?url=${url}&name=${name}`,
            singbox: `sing-box://import-remote-profile?url=${url}#${name}`,
            surge: `surge:///install-config?url=${url}`,
            shadowrocket: `shadowrocket://add/sub://${btoa(link)}?remark=${name}`,
            v2ray: `v2rayng://install-config?url=${url}`,
            base64: `v2rayng://install-config?url=${url}`,
            loon: `loon://import?sub=${url}&name=${name}`,
            quanx: `quantumult-x:///add-resource?remote-resource=${url}`,
        };
        const target = schemes[clientOf(profile)];
        if (target) window.location.href = target;
        else copyLink(profile);
    }

    async function toggleQr(profile) {
        const next = new Set(qrExpanded.value);
        if (next.has(profile.id)) {
            next.delete(profile.id);
            qrExpanded.value = next;
            return;
        }
        next.add(profile.id);
        qrExpanded.value = next;
        await nextTick();
        const canvas = qrCanvases.value[profile.id];
        if (canvas && linkFor(profile)) {
            try {
                await QRCode.toCanvas(canvas, linkFor(profile), {
                    width: 196,
                    margin: 2,
                    color: { dark: '#101014', light: '#ffffff' },
                });
            } catch {
                showToast(t('publicProfiles.qrGenerateFailed'), 'error');
            }
        }
    }

    function formatUpdated(profile) {
        const raw = profile.updatedAt || profile.lastUpdate || profile.updated_at;
        if (!raw) return '';
        const date = new Date(raw);
        if (!Number.isFinite(date.getTime())) return '';
        return t('shell.public.updatedAt', {
            time: date.toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            }),
        });
    }
    function trafficRatio(profile) {
        const traffic = profile.traffic || profile.userInfo;
        const total = Number(traffic?.total || 0);
        if (!total) return null;
        const used = Number(traffic.used ?? (Number(traffic.upload || 0) + Number(traffic.download || 0)));
        return Math.min(100, Math.max(0, (used / total) * 100));
    }
    function formatTraffic(profile) {
        const traffic = profile.traffic || profile.userInfo;
        if (!traffic) return '';
        const total = Number(traffic.total || 0);
        if (!total) return '';
        const used = Number(traffic.used ?? (Number(traffic.upload || 0) + Number(traffic.download || 0)));
        return t('shell.public.traffic', { used: formatBytes(used), total: formatBytes(total) });
    }

    async function fetchProfiles() {
        loading.value = true;
        error.value = '';
        try {
            const data = await api.get('/api/public/profiles');
            if (data.success) {
                profiles.value = Array.isArray(data.data) ? data.data : [];
                config.value = data.config || {};
                const serverLocale = config.value.defaultLocale;
                if (serverLocale && !hasStoredLocale()) setLocale(serverLocale);
            } else {
                error.value = t('shell.public.loadFailed');
            }
        } catch {
            error.value = t('shell.public.loadFailed');
        } finally {
            loading.value = false;
        }
    }
    async function fetchGuestbook() {
        if (!guestbookEnabled.value) return;
        guestbookLoading.value = true;
        guestbookError.value = false;
        try {
            const data = await api.get('/api/public/guestbook');
            if (data.success && Array.isArray(data.data)) {
                guestbookMessages.value = data.data;
            } else if (data.disabled) {
                guestbookMessages.value = [];
            } else {
                guestbookError.value = true;
            }
        } catch {
            guestbookError.value = true;
        } finally {
            guestbookLoading.value = false;
        }
    }
    function guestbookTypeLabel(type) {
        if (type === 'feature') return t('guestbook.typeFeature');
        if (type === 'bug') return t('guestbook.typeBug');
        return t('guestbook.typeGeneral');
    }
    function formatGuestbookTime(raw) {
        const date = new Date(raw || 0);
        if (!Number.isFinite(date.getTime()) || !raw) return '';
        return date.toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
            month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
        });
    }
    watch(guestbookEnabled, (enabled) => { if (enabled) fetchGuestbook(); }, { immediate: true });
    async function fetchClients() {
        try {
            const data = await api.get('/api/clients');
            if (data.success && Array.isArray(data.data)) clients.value = data.data;
        } catch {
            clients.value = [];
        }
    }

    // 自定义公开页文档标题兼容（DOMPurify 净化在 CustomPublicRenderer 内）
    const parsedCustom = computed(() =>
        parseCustomPageSource(customPageConfig.value.content || '', customPageConfig.value.css || '')
    );
    watch(
        () => [customPageConfig.value.enabled, parsedCustom.value.title],
        () => {
            if (customPageConfig.value.enabled === true && parsedCustom.value.title) {
                document.title = parsedCustom.value.title;
            }
        }
    );

    onMounted(() => {
        detectedPlatform.value = detectPlatform(navigator.userAgent, navigator.maxTouchPoints || 0);
        if (detectedPlatform.value) platformFilter.value = detectedPlatform.value;
        fetchProfiles();
        fetchClients();
    });
    onUnmounted(() => {
        qrExpanded.value = new Set();
        clearTimeout(copyFeedbackTimer);
    });
</script>

<template>
    <div class="public-page">
        <CustomPublicRenderer
            v-if="config.customPage?.enabled"
            :class="{ 'public-custom-full': config.customPage.useDefaultLayout === false }"
            :content="config.customPage.content"
            :css="config.customPage.css"
            :config="config"
            :profiles="profiles"
        >
            <template #hero>
                <section class="public-hero">
                    <h1>{{ heroTitle }}</h1>
                    <p>{{ heroLine }}</p>
                </section>
            </template>
            <template #announcements>
                <AnnouncementCard v-if="announcement?.enabled" :announcement="announcement" />
            </template>
            <template #profiles>
                <div v-if="loading" role="status">{{ t('publicProfiles.loading') }}</div>
                <div v-else-if="error" role="alert">
                    <p>{{ error }}</p>
                    <GlassButton @click="fetchProfiles">{{ t('shell.public.retry') }}</GlassButton>
                </div>
                <div v-else-if="profiles.length === 0" role="status">{{ t('shell.public.empty') }}</div>
                <div v-else class="public-grid">
                    <article v-for="profile in profiles" :key="profile.id" class="surface-card public-card">
                        <h3>{{ profile.name }}</h3>
                        <p v-if="profile.description" class="public-desc">{{ profile.description }}</p>
                        <div class="public-card-actions">
                            <GlassButton variant="primary" icon="copy" @click="copyLink(profile)">
                                {{ t('shell.public.copy') }}
                            </GlassButton>
                            <GlassButton icon="download" @click="importLink(profile)">
                                {{ t('shell.public.import') }}
                            </GlassButton>
                        </div>
                    </article>
                </div>
            </template>
            <template #guestbook>
                <GlassButton v-if="guestbookConfig.enabled !== false" @click="showGuestbook = true">
                    {{ t('publicProfiles.guestbook') }}
                </GlassButton>
            </template>
        </CustomPublicRenderer>

        <template v-else>
            <LiveGlassCard as="section" fallback-class="glass-regular glass-specular public-hero" class="public-hero">
                <div
                    class="public-hero-grid"
                    :class="{ 'is-single': profiles.length === 1, 'has-preview': !!firstProfile }"
                >
                <div class="public-hero-copy">
                    <MaskedHeading :text="heroTitle" />
                    <Motion as="p" v-bind="fadeUp(0.18)">{{ heroLine }}</Motion>
                    <!-- 聚合统计只在这里：订阅数量 + 节点总数 + 最近更新；
                         只有 1 组时总数/更新与卡片相同，改由卡片展示一次，不重复 -->
                    <Motion v-if="profiles.length" class="public-hero-meta" v-bind="fadeUp(0.26)">
                        <span class="public-hero-chip">
                            <GlassIcon name="profiles" :size="14" />
                            {{ t('shell.public.groupsCount', { count: profiles.length }) }}
                        </span>
                        <span v-if="totalNodes && profiles.length > 1" class="public-hero-chip">
                            <GlassIcon name="nodes" :size="14" />
                            {{ t('shell.public.totalNodes', { count: totalNodes }) }}
                        </span>
                        <span v-if="latestUpdatedLabel && profiles.length > 1" class="public-hero-chip">
                            <GlassIcon name="clock" :size="14" />
                            {{ latestUpdatedLabel }}
                        </span>
                    </Motion>
                    <Motion class="public-hero-actions" v-bind="fadeUp(0.32)">
                        <a href="#public-faq" class="public-hero-secondary" @click.prevent="scrollToFaq">
                            {{ t('shell.public.howToUse') }}
                            <GlassIcon name="chevronRight" :size="16" />
                        </a>
                    </Motion>
                </div>
                <Motion
                    v-if="firstProfile"
                    as="aside"
                    class="public-hero-preview"
                    v-bind="fadeUp(0.24)"
                    :aria-label="t('shell.public.heroPreview')"
                >
                    <div class="public-hero-preview-main">
                        <span class="public-hero-preview-label">{{ t('shell.public.heroPreview') }}</span>
                        <strong class="public-hero-preview-name">{{ firstProfile.name }}</strong>
                        <p v-if="firstProfile.description" class="public-desc">{{ firstProfile.description }}</p>
                        <!-- 预览信息：节点数 / 更新时间（后端聚合下发；未知时明示，不留空） -->
                        <ul class="public-hero-preview-meta">
                            <li>
                                <GlassIcon name="nodes" :size="14" />
                                {{
                                    firstProfile.nodeCount != null
                                        ? t('shell.public.nodesCount', { count: firstProfile.nodeCount })
                                        : t('shell.public.nodesUnknown')
                                }}
                            </li>
                            <li>
                                <GlassIcon name="clock" :size="14" />
                                {{ formatUpdated(firstProfile) || t('shell.public.updatedUnknown') }}
                            </li>
                        </ul>
                        <div
                            v-if="trafficRatio(firstProfile) != null"
                            class="public-traffic-bar"
                            role="img"
                            :aria-label="formatTraffic(firstProfile)"
                        >
                            <span :style="{ width: `${trafficRatio(firstProfile)}%` }"></span>
                        </div>
                        <span class="public-hero-traffic">
                            {{ formatTraffic(firstProfile) || t('shell.public.trafficUnknown') }}
                        </span>
                        <span class="public-hero-link">
                            <GlassIcon name="link" :size="13" />
                            {{ heroLinkHost ? `${heroLinkHost}/•••` : t('shell.public.linkUnavailable') }}
                        </span>
                        <label v-if="isSingleProfile" class="public-client-label public-hero-client">
                            <span>{{ t('shell.public.client') }}</span>
                            <select
                                :value="clientOf(firstProfile)"
                                :aria-label="t('shell.public.client')"
                                @change="selectedClient[firstProfile.id] = $event.target.value"
                            >
                                <option v-for="client in CLIENTS" :key="client.id" :value="client.id">
                                    {{ client.labelKey ? t(client.labelKey) : client.label }}
                                </option>
                            </select>
                        </label>
                        <!-- 复制订阅链接：首屏最高视觉优先级 -->
                        <GlassButton
                            v-if="isSingleProfile"
                            variant="primary"
                            block
                            class="public-hero-copy-btn"
                            :icon="copyButtonState(firstProfile) === 'success' ? 'check' : 'copy'"
                            @click="copyLink(firstProfile)"
                        >
                            {{
                                copyButtonState(firstProfile) === 'success'
                                    ? t('shell.public.copied')
                                    : t('shell.public.copy')
                            }}
                        </GlassButton>
                        <div v-if="isSingleProfile" class="public-hero-sub-actions">
                            <GlassButton icon="download" @click="importLink(firstProfile)">
                                {{ t('shell.public.import') }}
                            </GlassButton>
                        </div>
                        <p
                            v-if="isSingleProfile && copyFeedback?.id === firstProfile.id"
                            class="public-copy-feedback"
                            :class="`is-${copyFeedback.status}`"
                            :role="copyFeedback.status === 'error' ? 'alert' : 'status'"
                        >
                            <GlassIcon
                                :name="copyFeedback.status === 'success' ? 'check' : 'alert'"
                                :size="15"
                            />
                            {{
                                copyFeedback.status === 'success'
                                    ? t('shell.public.publicCopySuccessNext')
                                    : t('shell.public.publicCopyErrorDetail')
                            }}
                        </p>
                        <span class="public-hero-clients">{{ t('shell.public.heroClients') }}</span>
                        <a v-if="!isSingleProfile" href="#public-profiles" class="public-hero-secondary" @click.prevent="scrollToProfiles">
                            {{ t('shell.public.groupsCount', { count: profiles.length }) }}
                            <GlassIcon name="chevronRight" :size="16" />
                        </a>
                    </div>
                    <figure v-if="isSingleProfile" class="public-hero-qr">
                        <img
                            v-if="heroQrDataUrl"
                            :src="heroQrDataUrl"
                            :alt="t('shell.public.heroScan')"
                            width="112"
                            height="112"
                        />
                        <div v-else class="public-hero-qr-empty" role="status">
                            <GlassIcon name="qr" :size="22" />
                            <span>{{ t('shell.public.qrUnavailable') }}</span>
                        </div>
                        <figcaption>{{ t('shell.public.heroScan') }}</figcaption>
                    </figure>
                </Motion>
                </div>
            </LiveGlassCard>

            <AnnouncementCard
                v-if="announcement?.enabled"
                :announcement="announcement"
                class="public-announcement"
            />

            <Motion v-if="profiles.length >= 3" class="public-search-row" v-bind="fadeUp(0.4)">
                <div class="glass-thin public-search">
                    <GlassIcon name="search" :size="18" />
                    <input
                        v-model="search"
                        type="search"
                        :placeholder="t('shell.public.searchPlaceholder')"
                        :aria-label="t('shell.public.searchPlaceholder')"
                    />
                    <button
                        v-if="search"
                        type="button"
                        class="public-search-clear"
                        :aria-label="t('shell.public.clearSearch')"
                        @click="search = ''"
                    >
                        <GlassIcon name="x" :size="16" />
                    </button>
                </div>
                <span
                    v-if="!loading && profiles.length && search.trim()"
                    class="public-result-count"
                    aria-live="polite"
                >
                    {{ t('shell.public.groupsCount', { count: filteredProfiles.length }) }}
                </span>
            </Motion>

            <section v-if="loading" class="public-grid" aria-busy="true">
                <div v-for="i in 3" :key="i" class="surface-card public-card public-skeleton" aria-hidden="true">
                    <span class="sk sk-title"></span><span class="sk sk-meta"></span>
                    <span class="sk sk-field"></span><span class="sk sk-actions"></span>
                </div>
            </section>

            <section v-else-if="error" class="surface-card public-state" role="alert">
                <GlassIcon name="alert" :size="26" />
                <p>{{ error }}</p>
                <GlassButton variant="primary" @click="fetchProfiles">
                    {{ t('shell.public.retry') }}
                </GlassButton>
            </section>

            <section v-else-if="profiles.length === 0" class="surface-card public-state" role="status">
                <GlassIcon name="search" :size="26" />
                <p>{{ t('shell.public.empty') }}</p>
                <GlassButton variant="primary" @click="fetchProfiles">
                    {{ t('shell.public.refresh') }}
                </GlassButton>
            </section>

            <section v-else-if="filteredProfiles.length === 0" class="surface-card public-state" role="status">
                <GlassIcon name="search" :size="26" />
                <p>{{ t('shell.public.emptySearch') }}</p>
                <GlassButton variant="primary" @click="search = ''">
                    {{ t('shell.public.clearSearch') }}
                </GlassButton>
            </section>

            <div v-if="!loading && !error && profiles.length" class="public-steps-wrap">
            <ol class="public-steps" aria-label="steps">
                <li
                    :class="{
                        'is-done': copyStepState === 'copied',
                        'is-current': copyStepState === 'error',
                    }"
                    :aria-current="copyStepState === 'error' ? 'step' : undefined"
                >
                    <span class="public-step-num">
                        <GlassIcon v-if="copyStepState === 'copied'" name="check" :size="14" />
                        <template v-else>1</template>
                    </span>
                    {{ t('shell.public.stepCopy') }}
                    <span v-if="copyStepState === 'copied'" class="public-step-state">
                        {{ t('shell.public.publicStepDone') }}
                    </span>
                </li>
                <li aria-hidden="true" class="public-step-arrow"><GlassIcon name="chevronRight" :size="15" /></li>
                <li
                    :class="{ 'is-current': copyStepState === 'copied' }"
                    :aria-current="copyStepState === 'copied' ? 'step' : undefined"
                >
                    <span class="public-step-num">2</span>
                    {{ t('shell.public.stepClient') }}
                    <span v-if="copyStepState === 'copied'" class="public-step-state">
                        {{ t('shell.public.publicStepCurrent') }}
                    </span>
                </li>
                <li aria-hidden="true" class="public-step-arrow"><GlassIcon name="chevronRight" :size="15" /></li>
                <li><span class="public-step-num">3</span>{{ t('shell.public.stepImport') }}</li>
            </ol>
            </div>

            <section
                v-if="!loading && !error && filteredProfiles.length && !isSingleProfile"
                id="public-profiles"
                class="public-grid"
                :class="{ 'public-grid--single': filteredProfiles.length === 1 }"
            >
                <Motion
                    v-for="(profile, i) in filteredProfiles"
                    :key="profile.id"
                    class="public-card-wrap"
                    v-bind="inView(i)"
                >
                <article class="surface-card public-card">
                    <header>
                        <h2>{{ profile.name }}</h2>
                        <button
                            type="button"
                            class="public-qr-btn"
                            :class="{ 'is-open': qrExpanded.has(profile.id) }"
                            :title="t('shell.public.qr')"
                            :aria-label="t('shell.public.qr')"
                            :aria-expanded="qrExpanded.has(profile.id)"
                            @click="toggleQr(profile)"
                        >
                            <GlassIcon name="qr" :size="18" />
                            <span>{{ t('shell.public.qr') }}</span>
                        </button>
                    </header>
                    <p v-if="profile.description" class="public-desc">{{ profile.description }}</p>
                    <!-- 卡片信息各展示一次：节点数 / 流量 / 更新时间 -->
                    <ul class="public-meta">
                        <li v-if="profile.nodeCount != null" class="public-meta-strong">
                            {{ t('shell.public.nodesCount', { count: profile.nodeCount }) }}
                        </li>
                        <li v-if="formatTraffic(profile)">{{ formatTraffic(profile) }}</li>
                        <li v-if="formatUpdated(profile)">{{ formatUpdated(profile) }}</li>
                    </ul>

                    <div
                        v-if="trafficRatio(profile) != null"
                        class="public-traffic-bar"
                        role="img"
                        :aria-label="formatTraffic(profile)"
                    >
                        <span :style="{ width: `${trafficRatio(profile)}%` }"></span>
                    </div>
                    <label class="public-client-label">
                        <span>{{ t('shell.public.client') }}</span>
                        <select
                            :value="clientOf(profile)"
                            :aria-label="t('shell.public.client')"
                            @change="selectedClient[profile.id] = $event.target.value"
                        >
                            <option v-for="client in CLIENTS" :key="client.id" :value="client.id">
                                {{ client.labelKey ? t(client.labelKey) : client.label }}
                            </option>
                        </select>
                    </label>

                    <div v-if="qrExpanded.has(profile.id)" class="public-qr">
                        <canvas :ref="(el) => (qrCanvases[profile.id] = el)" width="196" height="196"></canvas>
                    </div>

                    <div class="public-card-actions">
                        <GlassButton
                            variant="primary"
                            :icon="copyButtonState(profile) === 'success' ? 'check' : 'copy'"
                            @click="copyLink(profile)"
                        >
                            {{
                                copyButtonState(profile) === 'success'
                                    ? t('shell.public.copied')
                                    : t('shell.public.copy')
                            }}
                        </GlassButton>
                        <GlassButton icon="download" @click="importLink(profile)">
                            {{ t('shell.public.import') }}
                        </GlassButton>
                    </div>
                    <p
                        v-if="copyFeedback?.id === profile.id"
                        class="public-copy-feedback"
                        :class="`is-${copyFeedback.status}`"
                        :role="copyFeedback.status === 'error' ? 'alert' : 'status'"
                    >
                        <GlassIcon
                            :name="copyFeedback.status === 'success' ? 'check' : 'alert'"
                            :size="15"
                        />
                        {{
                            copyFeedback.status === 'success'
                                ? t('shell.public.publicCopySuccessNext')
                                : t('shell.public.publicCopyErrorDetail')
                        }}
                    </p>
                </article>
                </Motion>
            </section>

            <section v-if="clients.length" class="public-clients">
                <h2>{{ t('publicProfiles.clientsTitle') }}</h2>
                <div class="public-platform-tabs" role="tablist" :aria-label="t('shell.public.client')">
                    <button
                        type="button"
                        role="tab"
                        class="public-platform-tab"
                        :class="{ 'is-active': platformFilter === 'all' }"
                        :aria-selected="platformFilter === 'all'"
                        @click="selectPlatform('all')"
                    >
                        {{ t('shell.public.platformAll') }}
                    </button>
                    <button
                        v-for="platform in clientPlatforms"
                        :key="platform"
                        type="button"
                        role="tab"
                        class="public-platform-tab"
                        :class="{ 'is-active': platformFilter === platform }"
                        :aria-selected="platformFilter === platform"
                        @click="selectPlatform(platform)"
                    >
                        {{ PLATFORM_LABELS[platform] || platform }}
                        <span v-if="platform === detectedPlatform" class="public-current-platform">
                            {{ t('shell.public.publicCurrentPlatform') }}
                        </span>
                    </button>
                </div>
                <p class="public-clients-showing" aria-live="polite">{{ clientsShowingLabel }}</p>
                <div class="public-grid">
                    <Motion
                        v-for="(client, i) in visibleClients"
                        :key="client.id || client.name"
                        class="public-card-wrap"
                        v-bind="inView(i)"
                    >
                    <article class="surface-card public-card public-client-card">
                        <h3>
                            {{ client.name }}
                            <span
                                v-if="recommendedClientIds.has(client.id || client.name)"
                                class="public-recommended"
                            >
                                {{ t('shell.public.recommended') }}
                            </span>
                        </h3>
                        <p v-if="client.description" class="public-desc public-client-desc">
                            {{ client.description }}
                        </p>
                        <a
                            v-if="client.url"
                            class="public-download"
                            :href="client.url"
                            target="_blank"
                            rel="noopener noreferrer"
                        >
                            <GlassIcon name="download" :size="16" />
                            {{ t('publicProfiles.download') }}
                            <GlassIcon name="external" :size="15" />
                        </a>
                    </article>
                    </Motion>
                </div>
                <div
                    v-if="filteredClientCount > 4 || hasOtherPlatformClients"
                    class="public-clients-more"
                >
                    <GlassButton
                        v-if="filteredClientCount > 4"
                        @click="clientsExpanded = !clientsExpanded"
                    >
                        {{ clientsExpandLabel }}
                    </GlassButton>
                    <GlassButton v-if="hasOtherPlatformClients" @click="showOtherPlatforms">
                        {{ t('shell.public.publicShowOtherPlatforms', { count: clients.length }) }}
                    </GlassButton>
                </div>
            </section>

            <section id="public-faq" class="public-faq">
                <h2>{{ t('shell.public.faqTitle') }}</h2>
                <Motion v-for="n in 3" :key="n" v-bind="inView(n - 1)">
                <details class="surface-card public-faq-item">
                    <summary>
                        {{ t(`shell.public.faq${n}Q`) }}
                        <GlassIcon name="chevronDown" :size="17" />
                    </summary>
                    <p>{{ t(`shell.public.faq${n}A`) }}</p>
                </details>
                </Motion>
            </section>

            <section v-if="guestbookEnabled" id="public-guestbook" class="public-guestbook-section">
                <div class="public-guestbook-head">
                    <div>
                        <h2>{{ t('shell.public.guestbookTitle') }}</h2>
                        <p>{{ t('shell.public.guestbookHint') }}</p>
                    </div>
                    <GlassButton variant="primary" icon="message" @click="showGuestbook = true">
                        {{ t('shell.public.guestbookWrite') }}
                    </GlassButton>
                </div>
                <button
                    type="button"
                    class="surface-card public-guestbook-entry"
                    @click="showGuestbook = true"
                >
                    <GlassIcon name="message" :size="22" />
                    <span class="public-guestbook-text">
                        <strong>{{ t('shell.public.guestbookWrite') }}</strong>
                        <small>{{ t('shell.public.guestbookHint') }}</small>
                    </span>
                    <GlassIcon name="chevronRight" :size="18" />
                </button>
                <div v-if="guestbookLoading" class="surface-card public-guestbook-state" role="status">
                    {{ t('shell.public.guestbookLoading') }}
                </div>
                <div v-else-if="guestbookError" class="surface-card public-guestbook-state" role="alert">
                    <p>{{ t('shell.public.guestbookLoadFailed') }}</p>
                    <GlassButton @click="fetchGuestbook">{{ t('shell.public.retry') }}</GlassButton>
                </div>
                <div v-else-if="guestbookMessages.length === 0" class="surface-card public-guestbook-state" role="status">
                    <GlassIcon name="message" :size="26" />
                    <strong>{{ t('shell.public.guestbookEmpty') }}</strong>
                    <small>{{ t('shell.public.guestbookEmptyHint') }}</small>
                </div>
                <ul v-else class="public-guestbook-list">
                    <li v-for="msg in guestbookMessages" :key="msg.id" class="surface-card public-guestbook-item">
                        <div class="public-guestbook-meta">
                            <span class="public-guestbook-avatar" aria-hidden="true">{{ (msg.nickname || '?').slice(0, 1) }}</span>
                            <strong>{{ msg.nickname || t('shell.public.guestbookAnonymous') }}</strong>
                            <span class="public-recommended">{{ guestbookTypeLabel(msg.type) }}</span>
                            <time>{{ formatGuestbookTime(msg.createdAt) }}</time>
                        </div>
                        <p>{{ msg.content }}</p>
                        <div v-if="msg.reply" class="public-guestbook-reply">
                            <strong>{{ t('shell.public.guestbookAdminReply') }}</strong>
                            <p>{{ msg.reply }}</p>
                        </div>
                    </li>
                </ul>
            </section>

            <Motion
                v-if="firstProfile"
                as="section"
                class="glass-regular glass-specular public-cta"
                v-bind="inView(0)"
            >
                <h2>{{ t('shell.public.ctaTitle') }}</h2>
                <p>{{ t('shell.public.ctaLine') }}</p>
                <div class="public-cta-actions">
                    <GlassButton variant="primary" @click="scrollToFaq">
                        {{ t('shell.public.howToUse') }}
                    </GlassButton>
                    <GlassButton v-if="guestbookEnabled" icon="message" @click="showGuestbook = true">
                        {{ t('publicProfiles.guestbook') }}
                    </GlassButton>
                </div>
            </Motion>
        </template>

        <GuestbookModal :show="showGuestbook" :config="guestbookConfig" @close="showGuestbook = false; fetchGuestbook()" />
    </div>
</template>

<style scoped>
    /* 自定义公开页关闭默认布局时全幅渲染（外壳 PublicLayout 同步放宽） */
    .public-custom-full {
        width: 100%;
        min-height: 100dvh;
    }
    .public-hero {
        position: relative;
        isolation: isolate;
        overflow: hidden;
        padding: var(--card-pad-lg);
        border-radius: var(--sheet-radius);
        margin-bottom: var(--gap-stack);
    }
    .public-hero-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gap-section);
        align-items: center;
        text-align: left;
    }
    @media (min-width: 860px) {
        .public-hero { padding: var(--hero-pad); }
        .public-hero-grid.has-preview {
            grid-template-columns: minmax(0, 1.05fr) minmax(340px, 0.95fr);
        }
        /* 只有 1 个订阅组：右侧卡片放大占满，避免左重右空留白 */
        .public-hero-grid.is-single.has-preview {
            grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr);
        }
        .public-hero-grid.is-single .public-hero-preview {
            padding: var(--card-pad-lg);
        }
        .public-hero-grid.is-single .public-hero-preview-name { font-size: 24px; }
    }
    .public-hero-copy { min-width: 0; }
    .public-hero-chip {
        display: inline-flex; align-items: center; gap: 6px;
        min-height: 32px; padding: 4px 12px;
        border: 1px solid var(--border-subtle); border-radius: var(--radius-pill);
        background: var(--surface-hover); color: var(--text-2);
    }
    .public-hero-preview {
        display: flex; gap: 14px; align-items: stretch; width: 100%; box-sizing: border-box;
        padding: var(--card-pad);
        border: 1px solid var(--border-subtle); border-radius: var(--card-radius);
        background: var(--surface-1); box-shadow: var(--shadow-md);
        min-width: 0;
    }
    .public-hero-preview-main {
        flex: 1; min-width: 0;
        display: flex; flex-direction: column; gap: 8px; justify-content: center;
    }
    .public-hero-preview-label {
        font-size: var(--micro-size); font-weight: 700; letter-spacing: 0.04em;
        color: var(--accent); text-transform: uppercase;
    }
    .public-hero-preview-name {
        font-size: 20px; line-height: 1.25; color: var(--text-1); overflow-wrap: anywhere;
    }
    .public-hero-link {
        display: inline-flex; align-items: center; gap: 6px;
        font-size: var(--caption-size); color: var(--text-2);
        font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
    }
    .public-hero-clients { font-size: var(--caption-size); color: var(--text-2); line-height: 1.5; }
    .public-hero-qr {
        margin: 0; flex-shrink: 0; align-self: center;
        display: flex; flex-direction: column; align-items: center; gap: 6px;
    }
    .public-hero-preview-meta {
        display: flex; flex-wrap: wrap; gap: 6px 14px;
        margin: 0; padding: 0; list-style: none;
        font-size: var(--caption-size); color: var(--text-2);
        font-variant-numeric: tabular-nums;
    }
    .public-hero-preview-meta li { display: inline-flex; align-items: center; gap: 5px; }
    .public-hero-qr img {
        width: 112px; height: 112px; border-radius: var(--field-radius);
        border: 1px solid var(--border-subtle); background: #fff;
    }
    .public-hero-qr-empty {
        width: 112px; height: 112px; border-radius: var(--field-radius);
        border: 1px dashed var(--border-strong); background: var(--surface-hover);
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        gap: 6px; padding: 8px; text-align: center;
        font-size: var(--micro-size); color: var(--text-2); line-height: 1.4;
    }
    .public-hero-qr figcaption { font-size: var(--micro-size); color: var(--text-2); font-weight: 600; }
    @media (max-width: 560px) {
        .public-hero-preview { flex-direction: column; }
        .public-hero-qr { align-self: center; }
    }
    @media (max-width: 480px) {
        .public-hero-qr img, .public-hero-qr-empty { width: 96px; height: 96px; }
        .public-hero-preview { padding: var(--card-pad-sm); }
    }
    /* Hero 背景光场：中性渐变慢速流动（只动 transform/opacity）；
       背景动画关闭 / plain 预设 / reduced-motion 时静止 */
    .public-hero::before {
        content: '';
        position: absolute;
        inset: -30% -10%;
        z-index: 0;
        pointer-events: none;
        background:
            radial-gradient(42% 52% at 18% 8%, var(--bg-glow-1), transparent 70%),
            radial-gradient(38% 48% at 88% 0%, var(--bg-glow-2), transparent 70%),
            radial-gradient(46% 56% at 55% 115%, var(--bg-glow-1), transparent 72%);
        opacity: 0.58;
        will-change: transform, opacity;
    }
    .public-hero > * {
        position: relative;
        z-index: 1;
    }
    html[data-bg-anim='on']:not([data-bg='plain']) .public-hero::before {
        animation: hero-glow-drift 16s ease-in-out infinite alternate;
    }
    @keyframes hero-glow-drift {
        from { transform: translate3d(-2.5%, -1.5%, 0) scale(1); opacity: 0.62; }
        50% { opacity: 0.82; }
        to { transform: translate3d(2.5%, 2%, 0) scale(1.07); opacity: 0.68; }
    }
    @media (prefers-reduced-motion: reduce) {
        .public-hero::before { animation: none !important; }
    }
    @media (max-width: 767px) {
        .public-hero, .public-cta { padding: var(--card-pad-lg); }
    }
    .public-hero-actions {
        display: flex;
        gap: var(--gap-actions);
        flex-wrap: wrap;
        margin-top: var(--gap-section);
    }
    .public-hero-secondary {
        display: inline-flex; align-items: center; gap: 4px;
        min-height: var(--control-h); padding: 10px var(--control-pad-x);
        border: 1px solid var(--border-strong); border-radius: var(--radius-pill);
        background: var(--surface-2); color: var(--text-1);
        font-size: var(--body-size); font-weight: 600; text-decoration: none;
        transition: background-color var(--duration-fast) var(--ease-out),
            border-color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-hero-secondary:active { transform: scale(0.97); }
    .public-hero-secondary:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    @media (hover: hover) and (pointer: fine) {
        .public-hero-secondary:hover { background: var(--surface-hover); border-color: var(--text-3); }
    }
    .public-cta {
        margin-top: var(--gap-public-section);
        padding: var(--hero-pad);
        border-radius: var(--sheet-radius);
        text-align: center;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--gap-actions);
    }
    .public-cta h2 { font-size: clamp(22px, 4vw, 30px); margin: 0; color: var(--text-1); }
    .public-cta p { margin: 0 0 var(--gap-grid); color: var(--text-2); font-size: var(--body-size); line-height: 1.6; }
    .public-cta-actions { display: flex; flex-wrap: wrap; gap: var(--gap-actions); justify-content: center; }
    .public-hero :deep(h1) {
        font-size: clamp(30px, 4.5vw, 44px);
        line-height: 1.08;
        margin: 0;
        color: var(--text-1);
        overflow-wrap: anywhere;
    }
    .public-hero p {
        max-width: 34em;
        margin: var(--gap-stack) 0 0;
        font-size: 16px;
        line-height: 1.6;
        color: var(--text-2);
    }
    .public-announcement {
        margin-bottom: var(--gap-stack);
    }
    .public-search {
        display: flex;
        align-items: center;
        gap: 10px;
        max-width: var(--search-max);
        min-height: var(--control-h-lg);
        padding: 4px var(--control-pad-x);
        border-radius: var(--radius-pill);
        color: var(--text-3);
        margin-bottom: var(--gap-stack);
    }
    .public-search input {
        flex: 1;
        min-width: 0;
        min-height: var(--control-h);
        border: 0;
        background: transparent;
        color: var(--text-1);
        font-size: 16px;
        outline: none;
    }
    .public-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gap-grid);
    }
    @media (min-width: 720px) {
        .public-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
        }
    }
    @media (min-width: 1024px) {
        .public-grid {
            grid-template-columns: repeat(3, minmax(0, 1fr));
        }
    }
    .public-card-wrap { min-width: 0; display: flex; }
    .public-card {
        flex: 1;
        padding: var(--card-pad);
        border-radius: var(--card-radius);
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
        transition: transform var(--duration-base) var(--ease-spring),
            border-color var(--duration-fast) var(--ease-out);
    }
    @media (hover: hover) and (pointer: fine) {
        .public-card:hover { transform: translateY(-2px); border-color: var(--border-standard); }
    }
    .public-card:active { transform: scale(0.99); }
    @media (prefers-reduced-motion: reduce) {
        .public-card { transition: none; }
        .public-card:hover, .public-card:active { transform: none; }
    }
    .public-card header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
    }
    .public-card h2,
    .public-card h3 {
        font-size: var(--section-title-size);
        margin: 0;
        color: var(--text-1);
        overflow-wrap: anywhere;
    }
    .public-qr-btn {
        min-width: var(--icon-btn);
        height: var(--icon-btn);
        padding: 0 14px;
        gap: 6px;
        font-size: var(--caption-size);
        font-weight: 600;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: var(--radius-pill);
        background: var(--surface-hover);
        color: var(--text-2);
        cursor: pointer;
    }
    .public-desc {
        margin: 0;
        color: var(--text-2);
        font-size: var(--body-size);
        line-height: 1.55;
        display: -webkit-box;
        -webkit-line-clamp: 3;
        -webkit-box-orient: vertical;
        overflow: hidden;
    }
    .public-meta {
        list-style: none;
        display: flex;
        flex-wrap: wrap;
        gap: 6px 14px;
        margin: 0;
        padding: 0;
        color: var(--text-2);
        font-size: var(--caption-size);
    }
    .public-client-label {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        font-size: var(--caption-size);
        color: var(--text-2);
        margin-top: auto;
    }
    .public-client-label select {
        min-height: var(--control-h);
        max-width: 58%;
        padding: 8px 12px;
        border: 1px solid var(--border-standard);
        border-radius: var(--radius-pill);
        background: var(--surface-1);
        color: var(--text-1);
        font-size: var(--body-size);
    }
    .public-qr {
        display: flex;
        justify-content: center;
        padding: 10px 0 2px;
    }
    .public-qr canvas {
        border-radius: var(--field-radius);
        max-width: 100%;
        height: auto;
    }
    .public-card-actions {
        display: flex;
        gap: var(--gap-actions);
        flex-wrap: wrap;
    }
    .public-card-actions > * {
        flex: 1;
    }
    .public-state {
        padding: 44px var(--card-pad-lg);
        border-radius: var(--card-radius);
        text-align: center;
        color: var(--text-2);
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--gap-grid);
    }
    .public-state p {
        margin: 0;
    }
    .public-skeleton {
        min-height: 220px;
        opacity: 0.55;
    }
    .public-clients,
    .public-faq {
        margin-top: var(--gap-public-section);
    }
    .public-clients h2,
    .public-faq h2 {
        font-size: 20px;
        margin: 0 0 var(--gap-grid);
        color: var(--text-1);
    }
    .public-download {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        min-height: var(--control-h);
        padding: 10px var(--control-pad-x);
        border: 1px solid var(--border-strong);
        border-radius: var(--radius-pill);
        background: var(--surface-2);
        color: var(--text-1);
        font-weight: 650;
        font-size: var(--body-size);
        text-decoration: none;
        margin-top: auto;
        align-self: flex-start;
        min-width: 168px;
        transition: background-color var(--duration-fast) var(--ease-out),
            border-color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-download:active { transform: scale(0.97); }
    .public-download:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    @media (hover: hover) and (pointer: fine) {
        .public-download:hover { background: var(--surface-3); border-color: var(--text-3); }
    }
    @media (prefers-reduced-motion: reduce) {
        .public-download, .public-hero-secondary { transition: none; }
        .public-download:active, .public-hero-secondary:active { transform: none; }
    }
    .public-faq-item {
        border-radius: var(--inner-radius);
        padding: 4px var(--card-pad-sm);
        margin-bottom: var(--gap-grid);
    }
    .public-faq-item summary {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        min-height: var(--control-h-lg);
        cursor: pointer;
        font-weight: 600;
        color: var(--text-1);
        list-style: none;
    }
    .public-faq-item summary::-webkit-details-marker {
        display: none;
    }
    .public-faq-item p {
        margin: 0 0 var(--gap-stack);
        color: var(--text-2);
        font-size: var(--body-size);
        line-height: 1.65;
    }
    .public-guestbook {
        margin-top: var(--gap-stack);
    }

    .public-hero-meta {
        display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
        margin-top: var(--gap-stack); color: var(--text-2);
        font-size: var(--caption-size); font-variant-numeric: tabular-nums;
    }
    .public-dot { width: 3px; height: 3px; border-radius: 50%; background: var(--text-3); opacity: 0.7; }
    .public-search-row {
        display: flex; align-items: center; justify-content: space-between;
        gap: var(--gap-grid); margin-bottom: var(--gap-stack);
    }
    .public-search-row .public-search { flex: 1; margin-bottom: 0; }
    .public-result-count { color: var(--text-2); font-size: var(--caption-size); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .public-search:focus-within { box-shadow: var(--focus-ring); }
    .public-search input::-webkit-search-cancel-button { display: none; }
    .public-search-clear {
        width: var(--icon-btn); height: var(--icon-btn); flex-shrink: 0; margin-right: -8px;
        display: inline-flex; align-items: center; justify-content: center;
        border: 0; border-radius: var(--radius-pill); background: transparent;
        color: var(--text-3); cursor: pointer;
    }
    @media (hover: hover) and (pointer: fine) {
        .public-search-clear:hover { background: var(--surface-hover); color: var(--text-1); }
        .public-qr-btn:hover { background: var(--surface-active); color: var(--text-1); }
        .public-faq-item summary:hover { color: var(--accent); }
    }
    .public-qr-btn { transition: background-color var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out); }
    .public-qr-btn:active { transform: scale(0.94); }
    .public-qr-btn.is-open { background: var(--accent-soft); color: var(--accent); }
    .public-meta-strong { color: var(--text-1); font-weight: 650; }
    .public-traffic-bar { height: 5px; border-radius: var(--radius-pill); background: var(--surface-3); overflow: hidden; }
    .public-traffic-bar span { display: block; height: 100%; border-radius: inherit; background: var(--accent); }
    .public-card:hover { box-shadow: var(--shadow-md); }
    .public-client-label select:focus-visible, .public-qr-btn:focus-visible,
    .public-search-clear:focus-visible, .public-faq-item summary:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    .public-faq-item summary :deep(svg) { transition: transform var(--duration-base) var(--ease-out); flex-shrink: 0; }
    .public-faq-item[open] summary :deep(svg) { transform: rotate(180deg); }
    .public-faq-item p { max-width: 72ch; }
    .public-state { color: var(--text-3); }
    .public-state p { color: var(--text-2); font-size: var(--body-size); }
    .public-skeleton { gap: 14px; opacity: 1; }
    .public-skeleton .sk { display: block; border-radius: var(--radius-pill); background: var(--surface-3); animation: sk-pulse 1.4s ease-in-out infinite; }
    .sk-title { width: 46%; height: 18px; } .sk-meta { width: 64%; height: 12px; }
    .sk-field { width: 100%; height: 44px; margin-top: auto; } .sk-actions { width: 100%; height: 44px; }
    @keyframes sk-pulse { 50% { opacity: 0.45; } }
    @media (prefers-reduced-motion: reduce) {
        .public-skeleton .sk { animation: none; }
        .public-faq-item summary :deep(svg) { transition: none; }
        .public-qr-btn:active { transform: none; }
    }
    @media (max-width: 480px) {
        .public-result-count { display: none; }
        .public-hero-actions > :first-child { flex: 1 1 auto; }
    }

    /* 三步主流程提示 */
    .public-steps {
        list-style: none; display: flex; align-items: center; flex-wrap: wrap;
        gap: 8px 10px; margin: 0 0 var(--gap-grid); padding: 0;
        color: var(--text-1); font-size: var(--body-size); font-weight: 600;
    }
    .public-steps li { display: inline-flex; align-items: center; gap: 8px; }
    .public-step-num {
        width: 24px; height: 24px; border-radius: 50%; flex-shrink: 0;
        display: inline-flex; align-items: center; justify-content: center;
        background: var(--accent); color: var(--accent-contrast);
        font-size: var(--micro-size); font-weight: 700; font-variant-numeric: tabular-nums;
    }
    .public-step-arrow { color: var(--text-2); }
    /* 平台筛选标签 */
    .public-platform-tabs {
        display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: var(--gap-grid);
    }
    .public-platform-tab {
        display: inline-flex; align-items: center; gap: 6px;
        min-height: 44px; padding: 8px 16px; cursor: pointer;
        border: 1px solid var(--border-standard); border-radius: var(--radius-pill);
        background: var(--surface-1); color: var(--text-2);
        font-size: var(--body-size); font-weight: 600;
        transition: background-color var(--duration-fast) var(--ease-out),
            color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-platform-tab:active { transform: scale(0.97); }
    .public-platform-tab.is-active { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }
    .public-platform-tab:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    @media (hover: hover) and (pointer: fine) {
        .public-platform-tab:not(.is-active):hover { background: var(--surface-hover); color: var(--text-1); }
    }
    .public-recommended {
        display: inline-flex; align-items: center; padding: 1px 8px;
        border-radius: var(--radius-pill); background: var(--accent-soft); color: var(--accent);
        font-size: var(--micro-size); font-weight: 700; vertical-align: middle;
    }
    .public-platform-tab.is-active .public-recommended { background: rgb(255 255 255 / 0.22); color: inherit; }
    .public-client-card h3 { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
    .public-client-desc { font-size: var(--caption-size); line-height: 1.6; color: var(--text-2); }
    .public-clients-more { display: flex; justify-content: center; margin-top: var(--gap-grid); }
    /* 留言板入口：整行卡片，易发现 */
    .public-guestbook-entry {
        width: 100%; margin-top: var(--gap-stack); cursor: pointer; text-align: left;
        display: flex; align-items: center; gap: 14px;
        padding: var(--card-pad); border-radius: var(--card-radius);
        color: var(--text-1); min-height: 72px;
        transition: transform var(--duration-base) var(--ease-spring), border-color var(--duration-fast) var(--ease-out);
    }
    .public-guestbook-entry:active { transform: scale(0.99); }
    .public-guestbook-entry:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    @media (hover: hover) and (pointer: fine) {
        .public-guestbook-entry:hover { transform: translateY(-2px); border-color: var(--border-standard); }
    }
    @media (prefers-reduced-motion: reduce) {
        .public-guestbook-entry, .public-platform-tab { transition: none; }
        .public-guestbook-entry:hover, .public-guestbook-entry:active,
        .public-platform-tab:active { transform: none; }
    }
    .public-guestbook-text { flex: 1; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .public-guestbook-text strong { font-size: var(--body-size); }
    .public-guestbook-text small { color: var(--text-2); font-size: var(--caption-size); }


    /* 评论区：底部明确区块，标题+入口+列表/空状态 */
    .public-guestbook-section { margin-top: var(--gap-section); }
    .public-guestbook-head { display: flex; align-items: flex-end; justify-content: space-between; gap: var(--gap-grid); flex-wrap: wrap; }
    .public-guestbook-head h2 { margin: 0; }
    .public-guestbook-head p { margin: 4px 0 0; color: var(--text-2); font-size: var(--body-size); }
    .public-guestbook-section .public-guestbook-entry { margin-top: var(--gap-stack); }
    .public-guestbook-state { margin-top: var(--gap-stack); padding: var(--card-pad); border-radius: var(--card-radius); display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center; color: var(--text-2); }
    .public-guestbook-state p { margin: 0; }
    .public-guestbook-list { list-style: none; margin: var(--gap-stack) 0 0; padding: 0; display: flex; flex-direction: column; gap: var(--gap-stack); }
    .public-guestbook-item { padding: var(--card-pad); border-radius: var(--card-radius); }
    .public-guestbook-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .public-guestbook-meta time { margin-left: auto; color: var(--text-2); font-size: var(--caption-size); font-variant-numeric: tabular-nums; }
    .public-guestbook-avatar { width: 32px; height: 32px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: var(--accent-soft); color: var(--accent); font-weight: 700; flex-shrink: 0; }
    .public-guestbook-item > p { margin: 10px 0 0; color: var(--text-1); font-size: var(--body-size); line-height: 1.65; white-space: pre-wrap; word-break: break-word; }
    .public-guestbook-reply { margin-top: 12px; padding: 12px 14px; border-radius: var(--inner-radius, 16px); background: var(--surface-2); }
    .public-guestbook-reply p { margin: 4px 0 0; color: var(--text-2); font-size: var(--body-size); line-height: 1.6; white-space: pre-wrap; }

    /* Hero 右侧操作卡：复制最高优先级，导入/二维码次级 */
    .public-hero-traffic { font-size: var(--caption-size); color: var(--text-2); font-variant-numeric: tabular-nums; }
    .public-hero-client { margin-top: 2px; }
    .public-hero-copy-btn {
        min-height: var(--control-h-lg, 52px);
        font-size: 16px;
        margin-top: 4px;
    }
    .public-hero-sub-actions { display: flex; gap: var(--gap-actions); flex-wrap: wrap; }
    .public-hero-sub-actions > * { flex: 1; }
    .public-hero-qr-btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        min-height: var(--control-h); padding: 10px var(--control-pad-x);
        border: 1px solid var(--border-strong); border-radius: var(--radius-pill);
        background: var(--surface-2); color: var(--text-1);
        font-size: var(--body-size); font-weight: 600; cursor: pointer; white-space: nowrap;
        transition: background-color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-hero-qr-btn:active { transform: scale(0.97); }
    .public-hero-qr-btn.is-open { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
    .public-hero-qr-btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
    @media (hover: hover) and (pointer: fine) {
        .public-hero-qr-btn:hover { background: var(--surface-hover); }
    }
    .public-hero-qr.is-expanded canvas { width: 196px; height: 196px; }
    @media (max-width: 560px) {
        .public-hero-preview { flex-direction: column; }
        .public-hero-qr { align-self: center; }
    }
    /* 复制反馈（成功/失败明确状态） */
    .public-copy-feedback {
        display: flex; align-items: flex-start; gap: 7px;
        margin: 0; padding: 10px 12px; border-radius: var(--inner-radius);
        font-size: var(--caption-size); font-weight: 600; line-height: 1.5;
    }
    .public-copy-feedback.is-success { background: var(--success-soft); color: var(--success); }
    .public-copy-feedback.is-error { background: var(--danger-soft); color: var(--danger); }
    .public-copy-feedback :deep(svg) { flex-shrink: 0; margin-top: 1px; }
    /* 三步状态：完成打勾、当前高亮 */
    .public-steps-wrap { margin: 0 0 var(--gap-grid); }
    .public-steps-wrap .public-steps { margin-bottom: 0; }
    .public-steps-feedback { margin-top: 10px; }
    .public-steps li.is-done { color: var(--success); }
    .public-steps li.is-done .public-step-num { background: var(--success); color: #fff; }
    .public-steps li.is-current {
        padding: 4px 12px 4px 4px; border-radius: var(--radius-pill);
        background: var(--accent-soft); box-shadow: inset 0 0 0 1px var(--accent);
    }
    .public-step-state {
        font-size: var(--micro-size); font-weight: 700;
        padding: 1px 8px; border-radius: var(--radius-pill);
        background: var(--surface-1); color: inherit;
    }
    /* 单个订阅组时卡片整行，不留半行空白 */
    @media (min-width: 720px) {
        .public-grid--single { grid-template-columns: minmax(0, 1fr); }
    }
    /* 客户端：当前平台提示（非推荐）、正在显示说明 */
    .public-current-platform {
        display: inline-flex; align-items: center; padding: 1px 8px;
        border-radius: var(--radius-pill); border: 1px solid currentColor;
        font-size: var(--micro-size); font-weight: 700; vertical-align: middle;
    }
    .public-clients-showing {
        margin: 0 0 var(--gap-grid); color: var(--text-2);
        font-size: var(--caption-size); font-variant-numeric: tabular-nums;
    }
    .public-clients-more { flex-wrap: wrap; gap: var(--gap-actions); }
</style>
