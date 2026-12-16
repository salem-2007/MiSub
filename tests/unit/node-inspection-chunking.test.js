import { describe, expect, it, vi } from 'vitest';
import {
    CHECK_CHUNK_SIZES as SERVER_CHUNK_SIZES,
    SUBREQUEST_BASELINE_RESERVE,
    WORKERS_FREE_SUBREQUEST_LIMIT,
    checkChunkSize,
    effectiveConcurrency,
} from '../../functions/modules/inspection/subrequest-budget.js';
import {
    CHECK_CHUNK_SIZES as CLIENT_CHUNK_SIZES,
    chunkCheckNodes,
} from '../../src/utils/node-inspection.js';
import {
    createBatchTask,
    runBatchTask,
    taskHasMore,
} from '../../functions/modules/inspection/batch-tasks.js';
import { resolveEntryIps } from '../../functions/modules/inspection/ip-intel.js';
import { lightweightCheck } from '../../functions/modules/inspection/availability.js';

const fp = (i) => String(i).padStart(64, '0');

describe('分片子请求预算', () => {
    it('前后端分片大小一致', () => {
        expect(CLIENT_CHUNK_SIZES).toEqual(SERVER_CHUNK_SIZES);
    });

    it('延迟分片最坏子请求不超免费版上限', () => {
        // 每节点最坏 DoH 2 + TCP 连接 1，另加基线预留
        const worst = checkChunkSize('latency') * 3 + SUBREQUEST_BASELINE_RESERVE;
        expect(worst).toBeLessThanOrEqual(WORKERS_FREE_SUBREQUEST_LIMIT);
        // 真实代理每节点 1 次 fetch
        expect(checkChunkSize('real-proxy') + SUBREQUEST_BASELINE_RESERVE).toBeLessThanOrEqual(
            WORKERS_FREE_SUBREQUEST_LIMIT
        );
    });

    it('392 节点切成每片至多 8 个的顺序分片', () => {
        const nodes = Array.from({ length: 392 }, (_, i) => i);
        const chunks = chunkCheckNodes(nodes, 'latency');
        expect(chunks).toHaveLength(49);
        expect(chunks.every((c) => c.length <= 8)).toBe(true);
        expect(chunks.flat()).toEqual(nodes);
        expect(chunkCheckNodes([], 'latency')).toEqual([]);
    });

    it('并发钳到 Workers 出站连接上限', () => {
        expect(effectiveConcurrency(20, 100)).toBe(6);
        expect(effectiveConcurrency(5, 100)).toBe(5);
        expect(effectiveConcurrency(5, 3)).toBe(3);
        expect(effectiveConcurrency(0, 0)).toBe(1);
    });
});

describe('批量任务分片续跑', () => {
    it('maxItems 只跑一片，pending 游标续跑到完成', async () => {
        const task = createBatchTask({
            type: 'latency',
            items: Array.from({ length: 20 }, (_, i) => ({ fingerprint: fp(i) })),
            concurrency: 5,
        });
        const worker = vi.fn(async () => {});
        await runBatchTask(task, worker, { maxItems: 8 });
        expect(task.completed).toBe(8);
        expect(task.status).toBe('running');
        expect(task.finishedAt).toBeNull();
        expect(taskHasMore(task)).toBe(true);

        await runBatchTask(task, worker, { maxItems: 8 });
        expect(task.completed).toBe(16);
        expect(taskHasMore(task)).toBe(true);

        await runBatchTask(task, worker, { maxItems: 8 });
        expect(task.completed).toBe(20);
        expect(task.status).toBe('completed');
        expect(taskHasMore(task)).toBe(false);
        expect(worker).toHaveBeenCalledTimes(20);
    });

    it('进度回填抛错不算单项失败、不重跑 worker、不卡死任务', async () => {
        const task = createBatchTask({
            type: 'latency',
            items: Array.from({ length: 4 }, (_, i) => ({ fingerprint: fp(i) })),
            maxRetries: 2,
        });
        const worker = vi.fn(async () => {});
        await runBatchTask(task, worker, {
            maxItems: 8,
            onProgress: async () => {
                throw new Error('Too many subrequests');
            },
        });
        expect(task.status).toBe('completed');
        expect(task.succeeded).toBe(4);
        expect(worker).toHaveBeenCalledTimes(4);
    });

    it('单项超时不重试（重试只会再烧子请求与时间）', async () => {
        const task = createBatchTask({
            type: 'latency',
            items: [{ fingerprint: fp(1) }],
            maxRetries: 2,
            timeoutMs: 1000,
        });
        task.timeoutMs = 20;
        const worker = vi.fn(() => new Promise(() => {}));
        await runBatchTask(task, worker, { sleep: async () => {} });
        expect(task.failed).toBe(1);
        expect(task.items[0].attempts).toBe(1);
        expect(task.items[0].error).toBe('timeout');
    });
});

describe('延迟模式 DNS 子请求', () => {
    const dohOk = (answers) =>
        vi.fn(async () => ({ ok: true, json: async () => ({ Answer: answers }) }));

    it('A 有公网结果只花 1 次 DoH，同域名缓存去重', async () => {
        const fetchImpl = dohOk([{ type: 1, data: '93.184.216.34' }]);
        const cache = new Map();
        const first = await resolveEntryIps('node.example.com', {
            fetchImpl,
            mode: 'latency',
            cache,
        });
        const second = await resolveEntryIps('node.example.com', {
            fetchImpl,
            mode: 'latency',
            cache,
        });
        expect(first.publicIps).toEqual(['93.184.216.34']);
        expect(second).toBe(first);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('A 无公网结果补查 AAAA（纯 v6），上限 2 次', async () => {
        const fetchImpl = vi.fn(async (url) => {
            const type = new URL(url).searchParams.get('type');
            return {
                ok: true,
                json: async () => ({
                    Answer: type === '28' ? [{ type: 28, data: '2606:4700:4700::1111' }] : [],
                }),
            };
        });
        const resolution = await resolveEntryIps('v6.example.com', {
            fetchImpl,
            mode: 'latency',
        });
        expect(resolution.publicIps).toEqual(['2606:4700:4700::1111']);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('同主机不同端口的轻量检测共享一次 DoH', async () => {
        const fetchImpl = dohOk([{ type: 1, data: '93.184.216.34' }]);
        const connectImpl = vi.fn(async () => {});
        const resolveCache = new Map();
        const a = await lightweightCheck('trojan://pw@example.com:443#HK', {
            fetchImpl,
            connectImpl,
            resolveCache,
        });
        const b = await lightweightCheck('trojan://pw@example.com:8443#HK2', {
            fetchImpl,
            connectImpl,
            resolveCache,
        });
        expect(a.outcome).toBe('reachable');
        expect(b.outcome).toBe('reachable');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(connectImpl).toHaveBeenCalledTimes(2);
    });
});
