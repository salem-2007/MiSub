<script setup>
    import { computed, nextTick, ref } from 'vue';
    import QRCode from 'qrcode';
    import GlassButton from '../glass/GlassButton.vue';
    import GlassIcon from '../glass/GlassIcon.vue';
    import { useToastStore } from '../../stores/toast.js';
    import { useI18n } from '../../i18n/index.js';
    import { getProfileShareIdentifier } from '../../utils/profile-link.js';
    import { copyTextToClipboard } from '../../utils/clipboard.js';

    /**
     * 订阅组输出链接块：自适应最前，每客户端一行（格式名+链接+复制+二维码）。
     * 管理端用 settings.profileToken 拼链接；若 profile 带服务端 links 则优先用它。
     */
    const props = defineProps({
        profile: { type: Object, default: null },
        token: { type: String, default: '' },
    });
    const { t } = useI18n();
    const { showToast } = useToastStore();
    const qrOpen = ref('');
    const qrCanvas = ref(null);

    const CLIENTS = [
        { id: 'default', labelKey: 'copyLink.autoDetect', format: '' },
        { id: 'clash', label: 'Clash', format: '?clash' },
        { id: 'singbox', label: 'Sing-Box', format: '?singbox' },
        { id: 'surge', label: 'Surge', format: '?surge' },
        { id: 'loon', label: 'Loon', format: '?loon' },
        { id: 'quanx', label: 'Quantumult X', format: '?quanx' },
        { id: 'egern', label: 'Egern', format: '?egern' },
        { id: 'shadowrocket', label: 'Shadowrocket', format: '?shadowrocket' },
        { id: 'v2ray', label: 'V2rayN', format: '?v2ray' },
        { id: 'base64', label: 'Base64', format: '?base64' },
    ];

    const baseUrl = computed(() => {
        if (!props.profile) return '';
        const links = props.profile.links || {};
        if (links.default) return links.default;
        if (props.profile.subscriptionUrl) return props.profile.subscriptionUrl;
        if (!props.token || props.token === 'auto' || !props.token.trim()) return '';
        return `${window.location.origin}/${props.token}/${getProfileShareIdentifier(props.profile)}`;
    });
    const rows = computed(() =>
        CLIENTS.map((client) => {
            const serverLink = props.profile?.links?.[client.id];
            return {
                ...client,
                label: client.labelKey ? t(client.labelKey) : client.label,
                link: serverLink || (baseUrl.value ? `${baseUrl.value}${client.format}` : ''),
            };
        }).filter((row) => row.link)
    );

    async function copy(row) {
        const ok = await copyTextToClipboard(row.link);
        showToast(ok ? t('copyLink.copied') : t('copyLink.copyFailed'), ok ? 'success' : 'error');
    }
    async function toggleQr(row) {
        qrOpen.value = qrOpen.value === row.id ? '' : row.id;
        if (!qrOpen.value) return;
        await nextTick();
        if (qrCanvas.value) {
            try {
                await QRCode.toCanvas(qrCanvas.value, row.link, {
                    width: 196,
                    margin: 2,
                    color: { dark: '#101014', light: '#ffffff' },
                });
            } catch {
                showToast(t('publicProfiles.qrGenerateFailed'), 'error');
            }
        }
    }
</script>

<template>
    <div>
        <p v-if="!baseUrl" class="field-error">{{ t('copyLink.tokenMissingHint') }}</p>
        <ul v-else class="profile-links">
            <li v-for="row in rows" :key="row.id" class="profile-link-row">
                <div class="profile-link-main">
                    <strong>{{ row.label }}</strong>
                    <span class="profile-link-url">{{ row.link }}</span>
                </div>
                <div class="profile-link-actions">
                    <GlassButton icon="copy" @click="copy(row)">{{ t('actions.copy') }}</GlassButton>
                    <GlassButton icon="qr" :aria-expanded="qrOpen === row.id" @click="toggleQr(row)">
                        {{ t('shell.public.qr') }}
                    </GlassButton>
                </div>
                <div v-if="qrOpen === row.id" class="profile-link-qr">
                    <canvas ref="qrCanvas" width="196" height="196"></canvas>
                </div>
            </li>
        </ul>
    </div>
</template>

<style scoped>
    .profile-links { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .profile-link-row {
        display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
        padding: 10px 12px; border: 1px solid var(--border-subtle);
        border-radius: var(--radius-lg); background: var(--surface-1);
    }
    .profile-link-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .profile-link-main strong { font-size: 14px; color: var(--text-1); }
    .profile-link-url { font-family: var(--font-mono); font-size: 11px; color: var(--text-3); overflow-wrap: anywhere; }
    .profile-link-actions { display: flex; gap: 8px; flex-shrink: 0; }
    .profile-link-qr { width: 100%; display: flex; justify-content: center; padding: 8px 0 4px; }
    .profile-link-qr canvas { border-radius: var(--radius-md); background: #fff; }
</style>
