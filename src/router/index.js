import { createRouter, createWebHistory } from 'vue-router';
import { isChunkLoadError, shouldReloadForChunkError } from '../utils/chunk-reload.js';
import { t } from '../i18n/index.js';

/**
 * 路由页标题解析。路由表是模块级常量，不能直接写 t()，
 * 约定 meta.titleKey（i18n key）或 meta.title（字面量）。
 */
export function translateRouteTitle(route, t) {
    const key = route?.meta?.titleKey;
    if (key) return t(key);
    return route?.meta?.title ? String(route.meta.title) : '';
}

const OverviewView = () => import('../views/OverviewView.vue');
const SourcesView = () => import('../views/SourcesView.vue');
const MySubscriptionsView = () => import('../views/MySubscriptionsView.vue');
const RulesView = () => import('../views/RulesView.vue');
const DataView = () => import('../views/DataView.vue');
const SettingsView = () => import('../views/SettingsView.vue');
const HomeView = () => import('../views/HomeView.vue');

let authContextResolver = () => ({ state: 'loading', loginPath: '/login' });

export function configureAuthGuard(resolver) {
    authContextResolver = typeof resolver === 'function' ? resolver : authContextResolver;
}

const SETTINGS_SECTION_IDS = 'basic|security|transform|inspection|notify|cron|public|ai|advanced';

const routes = [
    {
        path: '/',
        name: 'Home',
        component: HomeView,
        meta: { titleKey: 'pageTitles.home', isPublic: true },
    },
    {
        path: '/explore',
        name: 'Explore',
        component: HomeView,
        meta: { titleKey: 'pageTitles.publicPage', isPublic: true },
    },
    {
        path: '/overview',
        name: 'Overview',
        component: OverviewView,
        meta: { titleKey: 'pageTitles.overview', requiresAuth: true },
    },
    {
        path: '/sources',
        name: 'Sources',
        component: SourcesView,
        meta: { titleKey: 'pageTitles.sources', requiresAuth: true },
    },
    {
        path: '/profiles',
        name: 'Profiles',
        component: MySubscriptionsView,
        meta: { titleKey: 'pageTitles.profiles', requiresAuth: true },
    },
    {
        path: '/rules',
        name: 'Rules',
        component: RulesView,
        meta: { titleKey: 'pageTitles.rules', requiresAuth: true },
    },
    {
        path: '/data',
        name: 'Data',
        component: DataView,
        meta: { titleKey: 'pageTitles.data', requiresAuth: true },
    },
    {
        path: `/settings/:section(${SETTINGS_SECTION_IDS})`,
        name: 'Settings',
        component: SettingsView,
        meta: { titleKey: 'pageTitles.settings', requiresAuth: true },
    },
    {
        path: '/settings',
        redirect: (to) => ({ path: '/settings/basic', query: to.query }),
    },
    // 旧地址重定向（保留 query，如 ?focus=mytoken / ?status=error）
    { path: '/dashboard', redirect: (to) => ({ path: '/overview', query: to.query }) },
    {
        path: '/dashboard/groups',
        redirect: (to) => ({ path: '/sources', query: { ...to.query, tab: 'subscriptions' } }),
    },
    {
        path: '/dashboard/nodes',
        redirect: (to) => ({ path: '/sources', query: { ...to.query, tab: 'nodes' } }),
    },
    {
        path: '/dashboard/subscriptions',
        redirect: (to) => ({ path: '/profiles', query: to.query }),
    },
    {
        path: '/dashboard/settings',
        redirect: (to) => ({ path: '/settings/basic', query: to.query }),
    },
    {
        // 自定义登录路径 / 默认 /login / 404 伪装，Entrance 内部分发
        path: '/:pathMatch(.*)*',
        name: 'Entrance',
        component: () => import('../views/Entrance.vue'),
        meta: { title: 'MiSub', isPublic: true },
    },
];

const router = createRouter({
    history: createWebHistory(),
    routes,
    scrollBehavior(to, from, savedPosition) {
        if (savedPosition) return savedPosition;
        if (to.path === from.path) return false;
        return { top: 0 };
    },
});

router.onError((error) => {
    if (isChunkLoadError(error?.message) && shouldReloadForChunkError()) {
        window.location.reload();
    }
});

router.beforeEach((to) => {
    if (typeof document !== 'undefined') {
        const title = translateRouteTitle(to, t);
        document.title = title ? `${title} - MISUB` : 'MISUB';
    }
    if (!to.meta.requiresAuth) return true;
    const context = authContextResolver() || {};
    if (context.state === 'loading') return true;
    if (context.state === 'loggedIn') return true;
    return {
        path: context.loginPath || '/login',
        query: { redirect: to.fullPath },
    };
});

export default router;
