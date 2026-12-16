/**
 * Workers 子请求预算：批量检测分片上限的唯一口径。
 *
 * Cloudflare Workers 免费版每个请求（含 waitUntil 延续部分）最多
 * 50 个子请求（fetch / KV / D1 等都计入），付费版 1000。旧实现
 * 大批量走 waitUntil 在同一请求里跑完整批（上限 500 节点），
 * 每节点 DoH A+AAAA 2 次 + TCP 连接 + 每项进度回填 KV 读+写 2 次，
 * 约 10 个节点就耗尽 50 子请求：之后 DoH/KV 全失败、进度存不下、
 * 任务永远停在 running（前端轮询到超时），CPU 超限时报 1102。
 *
 * 修复口径：单次请求只处理一个分片（chunk），每片是独立请求、
 * 独立子请求预算；客户端顺序分片调用，或服务端任务用游标
 * （pending 项）+ /tasks/:id/continue 逐片推进。
 *
 * 每节点子请求估算（典型 / 最坏）：
 * - latency/lightweight：DoH 1（A 优先，同主机名请求内缓存去重，
 *   失败回退备用解析器或 AAAA 上限 2）+ TCP 连接 1 → 2 / 3
 * - entry-ip：DoH 2（A+AAAA）+ 情报（每 IP KV 读+fetch+KV 写，
 *   请求内按 IP 去重、未配置时零调用）→ 2~8 / 更高但失败只降级
 *   单项情报状态，不拖垮整片
 * - real-proxy/streaming：检测服务 fetch 1 → 1 / 1（自动排除
 *   触发时另有少量 KV 写，罕见）
 * 基线预留：鉴权/设置/黑名单/检测状态/限速/结果落库等约 15。
 */

export const WORKERS_FREE_SUBREQUEST_LIMIT = 50;
export const SUBREQUEST_BASELINE_RESERVE = 15;

/** 单请求分片大小（按类型子请求成本）。前端 src/utils/node-inspection.js 镜像同一数值。 */
export const CHECK_CHUNK_SIZES = Object.freeze({
    latency: 8,
    lightweight: 8,
    'entry-ip': 3,
    'real-proxy': 12,
    streaming: 12,
});

export function checkChunkSize(type) {
    return CHECK_CHUNK_SIZES[type] || CHECK_CHUNK_SIZES['entry-ip'];
}

/**
 * 执行并发上限：Workers 同时打开的出站连接有限（约 6），
 * 设置里 concurrency 最高可填 20，执行时钳到 6，避免连接排队
 * 互相挤占超时。并发不改变子请求总量，只影响同时占用。
 */
export const MAX_CHECK_CONCURRENCY = 6;

export function effectiveConcurrency(configured, itemCount) {
    const wanted = Math.max(1, Number(configured) || 5);
    return Math.max(1, Math.min(wanted, MAX_CHECK_CONCURRENCY, itemCount || 1));
}
