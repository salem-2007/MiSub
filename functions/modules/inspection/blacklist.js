/**
 * 节点黑名单（软删除）纯逻辑。
 *
 * - 以稳定指纹为键，机场改名/换订阅源都不能绕过；
 * - 排除只是标记，原始订阅与手动节点数据不被修改，随时可恢复；
 * - 记录来源：origin 区分机场订阅/手动节点，actor 区分用户主动/自动检测；
 * - 记录里只存指纹与展示元数据（名称/协议/服务器/端口），不存凭据与节点 URL。
 */

export const BLACKLIST_STATE_VERSION = 1;
export const BLACKLIST_ORIGINS = Object.freeze(['subscription', 'manual', 'unknown']);
export const BLACKLIST_ACTORS = Object.freeze(['user', 'auto', 'system']);

const MAX_RECORD_HISTORY = 20;

export function emptyBlacklistState() {
    return { version: BLACKLIST_STATE_VERSION, records: {}, updatedAt: null };
}

export function normalizeBlacklistState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyBlacklistState();
    const records = {};
    const source = raw.records && typeof raw.records === 'object' ? raw.records : {};
    for (const [fingerprint, record] of Object.entries(source)) {
        if (!record || typeof record !== 'object') continue;
        records[fingerprint] = normalizeRecord({ ...record, fingerprint });
    }
    return {
        version: BLACKLIST_STATE_VERSION,
        records,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
}

function normalizeRecord(record) {
    return {
        fingerprint: String(record.fingerprint || ''),
        name: String(record.name || ''),
        protocol: String(record.protocol || 'unknown'),
        server: String(record.server || ''),
        port: Number(record.port) || 0,
        identityConfidence: ['high', 'medium', 'low'].includes(record.identityConfidence)
            ? record.identityConfidence
            : 'low',
        origin: BLACKLIST_ORIGINS.includes(record.origin) ? record.origin : 'unknown',
        actor: BLACKLIST_ACTORS.includes(record.actor) ? record.actor : 'user',
        sourceId: record.sourceId ? String(record.sourceId) : null,
        sourceName: String(record.sourceName || ''),
        reason: String(record.reason || ''),
        status: record.status === 'candidate' ? 'candidate' : 'excluded',
        excludedAt: record.excludedAt || null,
        updatedAt: record.updatedAt || null,
        candidateAt: record.candidateAt || null,
        history: Array.isArray(record.history) ? record.history.slice(-MAX_RECORD_HISTORY) : [],
    };
}

function pushHistory(record, entry) {
    record.history = [...(record.history || []), entry].slice(-MAX_RECORD_HISTORY);
}

/**
 * 批量排除预览：不改状态，列出将排除/已排除/身份可信度低的节点，
 * 供前端确认清单。items: [{fingerprint,name,protocol,server,port,confidence,origin,sourceId,sourceName}]
 */
export function previewExclusions(state, items = []) {
    const normalized = normalizeBlacklistState(state);
    const seen = new Set();
    const preview = { toExclude: [], alreadyExcluded: [], lowConfidence: [], invalid: [] };
    for (const item of Array.isArray(items) ? items : []) {
        const fingerprint = String(item?.fingerprint || '');
        if (!/^[0-9a-f]{64}$/i.test(fingerprint)) {
            preview.invalid.push({ name: String(item?.name || ''), reason: 'invalid-fingerprint' });
            continue;
        }
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        const entry = {
            fingerprint,
            name: String(item.name || ''),
            protocol: String(item.protocol || 'unknown'),
            server: String(item.server || ''),
            port: Number(item.port) || 0,
            confidence: item.confidence || item.identityConfidence || 'low',
            origin: BLACKLIST_ORIGINS.includes(item.origin) ? item.origin : 'unknown',
            sourceId: item.sourceId ? String(item.sourceId) : null,
            sourceName: String(item.sourceName || ''),
        };
        if (normalized.records[fingerprint]) preview.alreadyExcluded.push(entry);
        else preview.toExclude.push(entry);
        if (entry.confidence === 'low') preview.lowConfidence.push(entry);
    }
    preview.total = preview.toExclude.length + preview.alreadyExcluded.length;
    return preview;
}

/**
 * 应用排除（单个/批量同一入口）。返回 {state, excluded:[fp], alreadyExcluded:[fp]}。
 * 已排除的只更新最近展示名/来源，不重置 excludedAt。
 */
export function applyExclusions(state, items = [], options = {}) {
    const next = normalizeBlacklistState(state);
    const now = options.now || new Date().toISOString();
    const reason = String(options.reason || '');
    const actor = BLACKLIST_ACTORS.includes(options.actor) ? options.actor : 'user';
    const excluded = [];
    const alreadyExcluded = [];
    for (const item of Array.isArray(items) ? items : []) {
        const fingerprint = String(item?.fingerprint || '');
        if (!/^[0-9a-f]{64}$/i.test(fingerprint)) continue;
        const existing = next.records[fingerprint];
        if (existing) {
            existing.name = String(item.name || existing.name || '');
            existing.updatedAt = now;
            alreadyExcluded.push(fingerprint);
            continue;
        }
        const record = normalizeRecord({
            fingerprint,
            name: item.name,
            protocol: item.protocol,
            server: item.server,
            port: item.port,
            identityConfidence: item.confidence || item.identityConfidence,
            origin: item.origin,
            actor,
            sourceId: item.sourceId,
            sourceName: item.sourceName,
            reason,
            status: 'excluded',
            excludedAt: now,
            updatedAt: now,
            history: [{ action: 'excluded', at: now, actor, reason }],
        });
        next.records[fingerprint] = record;
        excluded.push(fingerprint);
    }
    if (excluded.length || alreadyExcluded.length) next.updatedAt = now;
    return { state: next, excluded, alreadyExcluded };
}

/** 恢复（单个/批量）：删除黑名单记录即恢复输出；返回恢复与未找到清单。 */
export function restoreExclusions(state, fingerprints = [], options = {}) {
    const next = normalizeBlacklistState(state);
    const now = options.now || new Date().toISOString();
    const restored = [];
    const notFound = [];
    for (const raw of Array.isArray(fingerprints) ? fingerprints : []) {
        const fingerprint = String(raw || '');
        if (next.records[fingerprint]) {
            delete next.records[fingerprint];
            restored.push(fingerprint);
        } else {
            notFound.push(fingerprint);
        }
    }
    if (restored.length) next.updatedAt = now;
    return { state: next, restored, notFound };
}

/**
 * 清理失效黑名单（策略 C）：只删调用方已确认的指纹。
 * confirm !== true 时不执行，返回待确认清单——刷新流程永远不能自动清理。
 */
export function cleanupStaleExclusions(state, fingerprints = [], options = {}) {
    const list = (Array.isArray(fingerprints) ? fingerprints : []).map(String);
    if (options.confirm !== true) {
        return { state: normalizeBlacklistState(state), cleaned: [], requiresConfirm: list };
    }
    const { state: next, restored } = restoreExclusions(state, list, options);
    return { state: next, cleaned: restored, requiresConfirm: [] };
}

/** 策略 B：刷新时重新出现的已排除节点标记为恢复候选（仍不输出）。 */
export function markReacquireCandidates(state, fingerprints = [], options = {}) {
    const next = normalizeBlacklistState(state);
    const now = options.now || new Date().toISOString();
    const candidates = [];
    for (const raw of Array.isArray(fingerprints) ? fingerprints : []) {
        const record = next.records[String(raw || '')];
        if (record && record.status !== 'candidate') {
            record.status = 'candidate';
            record.candidateAt = now;
            record.updatedAt = now;
            pushHistory(record, {
                action: 'candidate',
                at: now,
                actor: 'system',
                reason: 'refresh-reacquire',
            });
            candidates.push(record.fingerprint);
        } else if (record) {
            candidates.push(record.fingerprint);
        }
    }
    if (candidates.length) next.updatedAt = now;
    return { state: next, candidates };
}

export function isExcluded(state, fingerprint) {
    return Boolean(normalizeBlacklistState(state).records[String(fingerprint || '')]);
}

export function excludedFingerprintSet(state) {
    return new Set(Object.keys(normalizeBlacklistState(state).records));
}

export function listBlacklistRecords(state) {
    return Object.values(normalizeBlacklistState(state).records).sort((a, b) =>
        String(b.excludedAt || '').localeCompare(String(a.excludedAt || ''))
    );
}
