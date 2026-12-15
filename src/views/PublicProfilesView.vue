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
        initial: reduceMotion.value ? { opacity: 1, y: 0 } : { opacity: 0, y: 16 },
        whileInView: { opacity: 1, y: 0 },
        viewport: { once: true, margin: '-40px' },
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

    const CLIENTS = [
        { id: 'default', label: 'Adaptive' },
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
    const totalNodes = computed(() =>
        profiles.value.reduce((sum, p) => sum + (Number(p.nodeCount) || 0), 0)
    );
    const copyFirstLabel = computed(() =>
        firstProfile.value?.name
            ? t('shell.public.copyNamed', { name: firstProfile.value.name })
            : t('shell.public.copyFirst')
    );
    function scrollToFaq() {
        document.getElementById('public-faq')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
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
        showToast(ok ? t('shell.public.copied') : t('shell.public.copyFailed'), ok ? 'success' : 'error');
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
        fetchProfiles();
        fetchClients();
    });
    onUnmounted(() => {
        qrExpanded.value = new Set();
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
                <MaskedHeading :text="heroTitle" />
                <Motion as="p" v-bind="fadeUp(0.18)">{{ heroLine }}</Motion>
                <Motion v-if="profiles.length" class="public-hero-meta" v-bind="fadeUp(0.26)">
                    <span>{{ t('shell.public.groupsCount', { count: profiles.length }) }}</span>
                    <span v-if="totalNodes" aria-hidden="true" class="public-dot"></span>
                    <span v-if="totalNodes">{{ t('shell.public.totalNodes', { count: totalNodes }) }}</span>
                    <span v-if="formatUpdated(firstProfile)" aria-hidden="true" class="public-dot"></span>
                    <span v-if="formatUpdated(firstProfile)">{{ formatUpdated(firstProfile) }}</span>
                </Motion>
                <Motion class="public-hero-actions" v-bind="fadeUp(0.32)">
                    <GlassButton
                        v-if="firstProfile"
                        variant="primary"
                        icon="copy"
                        @click="copyLink(firstProfile)"
                    >
                        {{ copyFirstLabel }}
                    </GlassButton>
                    <a href="#public-faq" class="public-hero-ghost" @click.prevent="scrollToFaq">
                        {{ t('shell.public.howToUse') }}
                    </a>
                </Motion>
            </LiveGlassCard>

            <AnnouncementCard
                v-if="announcement?.enabled"
                :announcement="announcement"
                class="public-announcement"
            />

            <Motion class="public-search-row" v-bind="fadeUp(0.4)">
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
                <span v-if="!loading && profiles.length" class="public-result-count" aria-live="polite">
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

            <section v-else class="public-grid">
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
                            <GlassIcon name="qr" :size="19" />
                        </button>
                    </header>
                    <p v-if="profile.description" class="public-desc">{{ profile.description }}</p>
                    <ul class="public-meta">
                        <li v-if="profile.nodeCount != null" class="public-meta-strong">
                            {{ t('shell.public.nodesCount', { count: profile.nodeCount }) }}
                        </li>
                        <li v-if="formatUpdated(profile)">{{ formatUpdated(profile) }}</li>
                        <li v-if="formatTraffic(profile)">{{ formatTraffic(profile) }}</li>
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
                                {{ client.label }}
                            </option>
                        </select>
                    </label>

                    <div v-if="qrExpanded.has(profile.id)" class="public-qr">
                        <canvas :ref="(el) => (qrCanvases[profile.id] = el)" width="196" height="196"></canvas>
                    </div>

                    <div class="public-card-actions">
                        <GlassButton variant="primary" icon="copy" @click="copyLink(profile)">
                            {{ t('shell.public.copy') }}
                        </GlassButton>
                        <GlassButton icon="download" @click="importLink(profile)">
                            {{ t('shell.public.import') }}
                        </GlassButton>
                    </div>
                </article>
                </Motion>
            </section>

            <section v-if="clients.length" class="public-clients">
                <h2>{{ t('publicProfiles.clientsTitle') }}</h2>
                <div class="public-grid">
                    <Motion
                        v-for="(client, i) in clients"
                        :key="client.id || client.name"
                        class="public-card-wrap"
                        v-bind="inView(i)"
                    >
                    <article class="surface-card public-card">
                        <h3>{{ client.name }}</h3>
                        <p v-if="client.description" class="public-desc">{{ client.description }}</p>
                        <a
                            v-if="client.url"
                            class="public-download"
                            :href="client.url"
                            target="_blank"
                            rel="noopener noreferrer"
                        >
                            {{ t('publicProfiles.download') }}
                            <GlassIcon name="external" :size="15" />
                        </a>
                    </article>
                    </Motion>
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
                <div v-if="guestbookConfig.enabled" class="public-guestbook">
                    <GlassButton @click="showGuestbook = true">
                        {{ t('publicProfiles.guestbook') }}
                    </GlassButton>
                </div>
            </section>

            <Motion
                v-if="firstProfile"
                as="section"
                class="glass-regular glass-specular public-cta"
                v-bind="inView(0)"
            >
                <h2>{{ t('shell.public.ctaTitle') }}</h2>
                <p>{{ t('shell.public.ctaLine') }}</p>
                <GlassButton variant="primary" icon="copy" @click="copyLink(firstProfile)">
                    {{ copyFirstLabel }}
                </GlassButton>
            </Motion>
        </template>

        <GuestbookModal :show="showGuestbook" :config="guestbookConfig" @close="showGuestbook = false" />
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
        padding: var(--hero-pad);
        border-radius: var(--sheet-radius);
        margin-bottom: var(--gap-stack);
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
    .public-hero-ghost {
        display: inline-flex; align-items: center; min-height: var(--control-h); padding: 10px var(--control-pad-x);
        border-radius: var(--radius-pill); color: var(--text-2); font-size: var(--body-size); font-weight: 600;
        text-decoration: none;
        transition: background-color var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .public-hero-ghost:active { transform: scale(0.97); }
    @media (hover: hover) and (pointer: fine) {
        .public-hero-ghost:hover { background: var(--surface-hover); color: var(--text-1); }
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
    .public-hero :deep(h1) {
        font-size: clamp(32px, 6vw, 52px);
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
        width: var(--icon-btn);
        height: var(--icon-btn);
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
        color: var(--text-3);
        font-size: var(--micro-size);
    }
    .public-client-label {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        font-size: var(--caption-size);
        color: var(--text-3);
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
        gap: 6px;
        min-height: var(--control-h);
        color: var(--accent);
        font-weight: 650;
        font-size: var(--body-size);
        text-decoration: none;
        margin-top: auto;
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
        margin-top: var(--gap-grid); color: var(--text-3);
        font-size: var(--caption-size); font-variant-numeric: tabular-nums;
    }
    .public-dot { width: 3px; height: 3px; border-radius: 50%; background: var(--text-3); opacity: 0.7; }
    .public-search-row {
        display: flex; align-items: center; justify-content: space-between;
        gap: var(--gap-grid); margin-bottom: var(--gap-stack);
    }
    .public-search-row .public-search { flex: 1; margin-bottom: 0; }
    .public-result-count { color: var(--text-3); font-size: var(--caption-size); white-space: nowrap; font-variant-numeric: tabular-nums; }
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
</style>
