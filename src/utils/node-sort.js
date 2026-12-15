/**
 * 手动节点页展示排序（纯展示/管理顺序，不改变存储顺序与订阅输出顺序；
 * 输出顺序由操作符链排序算子决定，两者互不影响）。
 *
 * key: manual（手动拖拽顺序，即原顺序）| name | protocol | region |
 *      latency | created | enabled
 * dir: asc | desc
 * 地区识别不了、延迟未测速、添加时间缺失的节点一律排最后（升降序都一样），
 * 不编造地区/延迟。排序稳定：同键保持原相对顺序。
 */
export const NODE_SORT_KEYS = ['manual', 'name', 'protocol', 'region', 'latency', 'created', 'enabled'];

export function normalizeNodeSort(value) {
    if (!value || typeof value !== 'object') return undefined;
    const key = NODE_SORT_KEYS.includes(value.key) ? value.key : 'manual';
    const dir = value.dir === 'desc' ? 'desc' : 'asc';
    return { key, dir };
}

function createdTime(item) {
    const raw = item?.createdAt ?? item?.addedAt ?? item?.createTime;
    if (raw === undefined || raw === null || raw === '') return null;
    const time = typeof raw === 'number' ? raw : Date.parse(raw);
    return Number.isFinite(time) ? time : null;
}

/**
 * @param {Array} items 节点列表（不修改原数组）
 * @param {{key:string, dir:string}} sort
 * @param {{latencyOf?:Function, regionOf?:Function, protocolOf?:Function}} helpers
 *   latencyOf 返回毫秒数或 null（未测速/失败）；regionOf 返回地区代码或 ''（未知）
 */
export function sortNodesForDisplay(items, sort, helpers = {}) {
    const list = Array.isArray(items) ? items : [];
    const key = sort?.key || 'manual';
    if (key === 'manual' || list.length < 2) return [...list];
    const dirFactor = sort?.dir === 'desc' ? -1 : 1;
    const { latencyOf, regionOf, protocolOf } = helpers;

    const valueOf = (item) => {
        switch (key) {
            case 'name':
                return String(item?.name || item?.id || '');
            case 'protocol':
                return protocolOf ? String(protocolOf(item) || '') : '';
            case 'region': {
                const region = regionOf ? String(regionOf(item) || '') : '';
                return region || null; // 未知地区排最后
            }
            case 'latency': {
                const latency = latencyOf ? latencyOf(item) : null;
                return Number.isFinite(latency) ? latency : null; // 未测速排最后
            }
            case 'created':
                return createdTime(item); // 缺失排最后
            case 'enabled':
                return item?.enabled ? 0 : 1; // 升序=启用在前
            default:
                return null;
        }
    };

    return list
        .map((item, index) => ({ item, index, value: valueOf(item) }))
        .sort((a, b) => {
            const aMissing = a.value === null || a.value === undefined || a.value === '';
            const bMissing = b.value === null || b.value === undefined || b.value === '';
            if (aMissing && bMissing) return a.index - b.index;
            if (aMissing) return 1;
            if (bMissing) return -1;
            let cmp;
            if (typeof a.value === 'number' && typeof b.value === 'number') {
                cmp = a.value - b.value;
            } else {
                cmp = String(a.value).localeCompare(String(b.value), 'zh-CN', {
                    numeric: true,
                    sensitivity: 'base',
                });
            }
            if (cmp !== 0) return cmp * dirFactor;
            // 次级键：名称，保证同组内顺序稳定可预期
            if (key !== 'name') {
                const byName = String(a.item?.name || '').localeCompare(
                    String(b.item?.name || ''),
                    'zh-CN',
                    { numeric: true, sensitivity: 'base' }
                );
                if (byName !== 0) return byName;
            }
            return a.index - b.index;
        })
        .map((entry) => entry.item);
}
