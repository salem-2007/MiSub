/**
 * MiSub Core Processing Service
 * Handles the logic of: Profile Resolving -> Node Fetching -> Transformation Pipeline -> Response Rendering
 */

import { generateCombinedNodeList } from './subscription-service.js';
import { transformBuiltinSubscription } from '../modules/subscription/transformer-factory.js';
import {
    renderClashFromIniTemplate,
    renderSingboxFromIniTemplate,
    renderSurgeFromIniTemplate,
    renderLoonFromIniTemplate,
    renderQuanxFromIniTemplate,
    renderEgernFromIniTemplate,
} from '../modules/subscription/template-pipeline.js';
import { getBuiltinTemplate } from '../modules/subscription/builtin-template-registry.js';
import { fetchTransformTemplate } from '../modules/subscription/transform-template-cache.js';
import { resolveRuleTemplateSource } from '../modules/rule-template-handler.js';
import { base64EncodeUtf8 } from '../modules/utils.js';
import yaml from 'js-yaml';
import { urlsToClashProxies } from '../utils/url-to-clash.js';
import { resolveSafeDnsConfig } from '../modules/subscription/safe-dns.js';
import { applyMihomoChainProxyToClashConfig } from '../modules/subscription/mihomo-chain-proxy.js';
import {
    applyClashEnhanceToConfig,
    normalizeClashEnhance,
    dnsPresetOverride,
} from '../modules/subscription/clash-enhance.js';
import {
    buildRenderCacheKey,
    getCachedRender,
    setCachedRender,
} from '../modules/subscription/output-cache.js';
import {
    getRemoteProviderDefinitions,
    REMOTE_SOURCES,
} from '../modules/subscription/builtin-rules-provider.js';

function getTemplateExtension(templateUrl) {
    const raw = typeof templateUrl === 'string' ? templateUrl.trim() : '';
    if (!raw) return '';

    try {
        const parsed = new URL(raw);
        return parsed.pathname.split('/').pop()?.split('.').pop()?.toLowerCase() || '';
    } catch {
        const cleanPath = raw.split('#')[0].split('?')[0];
        return cleanPath.split('/').pop()?.split('.').pop()?.toLowerCase() || '';
    }
}

export function isIniTemplateSource(templateSource, builtinTemplateEntry = null) {
    if (builtinTemplateEntry?.format === 'ini') return true;
    if (templateSource?.kind === 'custom') return true;
    return getTemplateExtension(templateSource?.value) === 'ini';
}

function stripInternalProxyFields(proxy) {
    if (!proxy || typeof proxy !== 'object') return proxy;
    const { metadata, ...publicProxy } = proxy;
    return publicProxy;
}

function deduplicateProxyNames(proxies) {
    const seen = new Map();
    proxies.forEach((proxy) => {
        if (!proxy?.name) return;
        const originalName = proxy.name;
        const count = seen.get(originalName) || 0;
        seen.set(originalName, count + 1);
        if (count > 0) {
            proxy.name = `${originalName} ${count + 1}`;
        }
    });
}

export function isClashYamlProfileTemplate(templateText) {
    if (typeof templateText !== 'string' || templateText.trim() === '') return false;

    try {
        const parsed = yaml.load(templateText);
        return Boolean(
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            Array.isArray(parsed['proxy-groups']) &&
            Array.isArray(parsed.rules)
        );
    } catch {
        return false;
    }
}

/**
 * Extract the MiSub-only YAML chain declaration and normalize it to the unified model.
 *
 * Example:
 * x-misub-chain-proxy:
 *   entry-group: 🔗 链式前置
 *   landing-group: 🔗 链式落地
 *   clone-prefix: "🔗 链式落地|"
 */
function normalizeYamlChainConfigs(config) {
    const rawDeclaration = config['x-misub-chain-proxy'];
    delete config['x-misub-chain-proxy'];

    let declarations = [];
    if (Array.isArray(rawDeclaration)) {
        declarations = rawDeclaration;
    } else if (rawDeclaration && typeof rawDeclaration === 'object') {
        declarations = [rawDeclaration];
    }

    return declarations
        .filter(
            (declaration) =>
                declaration && typeof declaration === 'object' && !Array.isArray(declaration)
        )
        .map((declaration) => ({
            ...declaration,
            // Long names are the documented YAML form; short names mirror the unified model.
            group: declaration.group ?? declaration['landing-group'],
            entry: declaration.entry ?? declaration['entry-group'],
            prefix: declaration.prefix ?? declaration['clone-prefix'],
        }));
}

export function renderClashYamlProfileTemplate(templateText, nodeList, options = {}) {
    const config = yaml.load(templateText);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return '';
    }

    const nodeUrls = String(nodeList || '')
        .split(/\r?\n+/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
    const proxies = urlsToClashProxies(nodeUrls, options).map(stripInternalProxyFields);
    deduplicateProxyNames(proxies);

    const chainConfigs = normalizeYamlChainConfigs(config);
    config.proxies = proxies;
    if (chainConfigs.length > 0) {
        applyMihomoChainProxyToClashConfig(config, {
            chainConfigs,
            enableDialerProxy: Boolean(options.isMeta),
        });
    }

    // DNS 覆写 / Clash 增强在 YAML 模板模式下同样生效（此前被静默忽略）：
    // customDnsOverride > DNS 预设 > 模板自带 dns，仍走安全解析。
    const dnsInput =
        options.customDnsOverride && String(options.customDnsOverride).trim()
            ? options.customDnsOverride
            : dnsPresetOverride(normalizeClashEnhance(options.clashEnhance).dnsPreset) ||
              config.dns;
    const finalConfig = {
        ...config,
        'allow-lan': false,
        'bind-address': '127.0.0.1',
        ipv6: false,
        'external-controller': '127.0.0.1:9090',
        dns: resolveSafeDnsConfig(dnsInput, {
            mode: options.dnsMode,
            proxyGroup: '🌐 DNS 出口',
        }),
        proxies: config.proxies,
    };
    applyClashEnhanceToConfig(finalConfig, options.clashEnhance, {
        mihomo: Boolean(options.isMeta),
        validProviders: new Set(Object.keys(REMOTE_SOURCES)),
        ensureProviders: (ruleLines) =>
            getRemoteProviderDefinitions(
                'clash',
                ruleLines
                    .map((line) => String(line).split(',').map((p) => p.trim()))
                    .filter((parts) => parts[0] === 'RULE-SET' && REMOTE_SOURCES[parts[1]])
                    .map((parts) => ({ type: 'rule-provider', provider: parts[1] })),
                { isChinaClient: options.isChinaClient }
            ),
    });

    return yaml.dump(
        finalConfig,
        {
            indent: 2,
            lineWidth: -1,
            noRefs: true,
            quotingType: '"',
            forceQuotes: false,
        }
    );
}

export class ProcessorService {
    /**
     * Generate nodes based on target format and configuration
     * @param {Object} context
     * @param {Object} config
     * @param {Object} params
     */
    static async processNodes(context, config, params) {
        const {
            userAgent,
            targetMisubs,
            prependedContent,
            generationSettings,
            isDebugToken,
            shouldSkipCertVerify,
        } = params;

        // 1. Fetch and combine nodes
        const combinedNodeList = await generateCombinedNodeList(
            context,
            { ...config, enableAccessLog: false },
            userAgent,
            targetMisubs,
            prependedContent,
            generationSettings,
            isDebugToken,
            shouldSkipCertVerify
        );

        return combinedNodeList;
    }

    /**
     * Render the combined node list into the final format
     * @param {Object} options
     */
    static async renderOutput(options) {
        const {
            targetFormat,
            combinedNodeList,
            subName,
            config,
            builtinOptions = {},
            templateSource = { kind: 'none', value: '' },
            managedConfigUrl,
            storageAdapter,
            userInfoHeader,
        } = options || {};

        // 渲染缓存：相同节点列表 + 相同选项的输出是确定性的。
        // userInfoHeader 不进缓存（流量头每次现算），只缓存正文与模板头。
        const cacheKey = buildRenderCacheKey({
            targetFormat,
            combinedNodeList,
            subName,
            config,
            builtinOptions,
            templateSource,
            managedConfigUrl,
        });
        const cached = getCachedRender(cacheKey);
        if (cached) {
            return {
                content: cached.content,
                contentType: cached.contentType,
                headers: {
                    ...cached.headers,
                    ...(userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {}),
                },
            };
        }

        const finish = (content, contentType, templateHeaders = {}) => {
            setCachedRender(cacheKey, { content, contentType, headers: templateHeaders });
            return {
                content,
                contentType,
                headers: {
                    ...templateHeaders,
                    ...(userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {}),
                },
            };
        };

        // Check for Base64 (simplest case)
        if (targetFormat === 'base64') {
            return finish(base64EncodeUtf8(combinedNodeList), 'text/plain; charset=utf-8');
        }

        // 先解析模板：ini / Clash YAML 模板会完全替代内置生成结果，
        // 旧实现先跑一遍内置生成（500 节点全量解析）再丢弃，等于双倍 CPU。
        const shouldApplyTemplate = !builtinOptions.hiddifyCompatible;
        const builtinTemplateEntry =
            shouldApplyTemplate && templateSource.kind === 'builtin'
                ? getBuiltinTemplate(templateSource.value)
                : null;
        const customTemplateEntry =
            shouldApplyTemplate && templateSource.kind === 'custom'
                ? await resolveRuleTemplateSource(storageAdapter, templateSource)
                : null;
        const remoteTemplateUrl =
            shouldApplyTemplate && templateSource.kind === 'remote' ? templateSource.value : '';

        let templateText = null;
        let isIniTemplate = false;
        if (builtinTemplateEntry || customTemplateEntry || remoteTemplateUrl) {
            templateText =
                builtinTemplateEntry?.content ||
                customTemplateEntry?.content ||
                (await fetchTransformTemplate(storageAdapter, remoteTemplateUrl));
            isIniTemplate = isIniTemplateSource(
                templateSource,
                builtinTemplateEntry || customTemplateEntry
            );
        }

        if (templateText && isIniTemplate) {
            const renderParams = {
                nodeList: combinedNodeList,
                fileName: subName,
                targetFormat,
                ruleLevel: builtinOptions.ruleLevel,
                interval: config.UpdateInterval || 86400,
                managedConfigUrl,
                skipCertVerify: builtinOptions.skipCertVerify,
                enableUdp: builtinOptions.enableUdp,
                isMeta: builtinOptions.isMeta,
                customDnsOverride: builtinOptions.customDnsOverride || '',
                clashEnhance: builtinOptions.clashEnhance || null,
                dnsMode: builtinOptions.dnsMode || 'clean',
                isChinaClient: builtinOptions.isChinaClient,
            };
            let contentType = 'text/plain; charset=utf-8';
            let finalContent;
            switch (targetFormat) {
                case 'clash':
                    finalContent = renderClashFromIniTemplate(templateText, renderParams);
                    contentType = 'application/x-yaml; charset=utf-8';
                    break;
                case 'singbox':
                case 'sing-box':
                    finalContent = renderSingboxFromIniTemplate(templateText, renderParams);
                    contentType = 'application/json; charset=utf-8';
                    break;
                case 'surge':
                case 'surge&ver=4':
                    finalContent = renderSurgeFromIniTemplate(templateText, renderParams);
                    break;
                case 'loon':
                    finalContent = renderLoonFromIniTemplate(templateText, renderParams);
                    break;
                case 'quanx':
                    finalContent = renderQuanxFromIniTemplate(templateText, renderParams);
                    break;
                case 'egern':
                    finalContent = renderEgernFromIniTemplate(templateText, renderParams);
                    contentType = 'application/x-yaml; charset=utf-8';
                    break;
                default:
                    finalContent = undefined;
            }
            if (finalContent !== undefined) {
                return finish(finalContent, contentType);
            }
            // 未知格式落回内置生成（与旧行为一致）
        } else if (
            templateText &&
            targetFormat === 'clash' &&
            isClashYamlProfileTemplate(templateText)
        ) {
            const finalContent = renderClashYamlProfileTemplate(
                templateText,
                combinedNodeList,
                builtinOptions
            );
            return finish(finalContent, 'application/x-yaml; charset=utf-8', {
                'X-MiSub-Template-Mode': 'clash-yaml-profile',
            });
        }

        const builtinProxyContent = transformBuiltinSubscription(combinedNodeList, targetFormat, {
            ...builtinOptions,
            managedConfigUrl,
        });

        if (!builtinProxyContent) {
            // Fallback to raw Base64 if generator fails
            return finish(base64EncodeUtf8(combinedNodeList), 'text/plain; charset=utf-8');
        }

        let contentType = 'text/plain; charset=utf-8';
        if (targetFormat === 'clash' || targetFormat === 'egern')
            contentType = 'application/x-yaml; charset=utf-8';
        else if (targetFormat === 'singbox' || targetFormat === 'sing-box')
            contentType = 'application/json; charset=utf-8';

        return finish(builtinProxyContent, contentType);
    }
}
