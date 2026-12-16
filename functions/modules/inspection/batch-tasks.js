/**
 * 批量检测任务模型与本地执行器（纯逻辑 + 注入式 worker）。
 *
 * - 任务记录只存指纹与展示元数据，不存节点 URL/凭据；
 *   执行时由调用方按指纹从当前订阅/手动节点/快照解析节点配置，
 *   节点已不存在则该项记 node-not-found，不用旧凭据硬跑。
 * - 支持排队、进度、失败重试、单项超时、并发限制、取消；
 * - Cloudflare Queues 为可选增强：绑定存在时入队消息 {taskId}，
 *   否则本地执行（Pages Functions 无队列消费者，见文档）。
 * - 检测缓存按类型分有效期；缓存键含节点指纹，关键配置变化
 *   （指纹变化）天然失效，旧缓存不会被新配置命中。
 */

export const BATCH_TASK_TYPES = Object.freeze([
    'entry-ip',
    'lightweight',
    'real-proxy',
    'streaming',
    'latency',
]);

export const BATCH_TASK_STATUSES = Object.freeze([
    'queued',
    'running',
    'completed',
    'failed',
    'cancelled',
]);

const MAX_TASKS_KEPT = 50;

export function createBatchTask(input = {}) {
    const items = (Array.isArray(input.items) ? input.items : [])
        .filter((item) => item && /^[0-9a-f]{64}$/i.test(String(item.fingerprint || '')))
        .map((item) => ({
            fingerprint: String(item.fingerprint),
            name: String(item.name || ''),
            protocol: String(item.protocol || 'unknown'),
            server: String(item.server || ''),
            port: Number(item.port) || 0,
            sourceId: item.sourceId ? String(item.sourceId) : null,
            status: 'pending',
            attempts: 0,
            error: null,
            finishedAt: null,
        }));
    const now = input.now || new Date().toISOString();
    return {
        id:
            input.id ||
            `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
        type: BATCH_TASK_TYPES.includes(input.type) ? input.type : 'entry-ip',
        status: 'queued',
        items,
        total: items.length,
        completed: 0,
        succeeded: 0,
        failed: 0,
        concurrency: Math.min(20, Math.max(1, Number(input.concurrency) || 5)),
        maxRetries: Math.min(5, Math.max(0, Number(input.maxRetries) || 0)),
        timeoutMs: Math.min(120000, Math.max(1000, Number(input.timeoutMs) || 8000)),
        cancelRequested: false,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
    };
}

export function emptyTaskState() {
    return { version: 1, tasks: [] };
}

export function normalizeTaskState(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tasks)) return emptyTaskState();
    return { version: 1, tasks: raw.tasks.slice(-MAX_TASKS_KEPT) };
}

export function upsertTask(state, task) {
    const next = normalizeTaskState(state);
    const index = next.tasks.findIndex((item) => item.id === task.id);
    if (index === -1) next.tasks.push(task);
    else next.tasks[index] = task;
    next.tasks = next.tasks.slice(-MAX_TASKS_KEPT);
    return next;
}

export function requestTaskCancel(state, taskId) {
    const next = normalizeTaskState(state);
    const task = next.tasks.find((item) => item.id === taskId);
    if (!task) return { state: next, task: null };
    if (task.status === 'queued' || task.status === 'running') {
        task.cancelRequested = true;
        if (task.status === 'queued') {
            task.status = 'cancelled';
            task.finishedAt = new Date().toISOString();
            for (const item of task.items) {
                if (item.status === 'pending') item.status = 'cancelled';
            }
        }
    }
    return { state: next, task };
}

/** 重试：把失败/取消项重置为 pending 并重新排队（已成功项不重跑）。 */
export function retryTask(state, taskId) {
    const next = normalizeTaskState(state);
    const task = next.tasks.find((item) => item.id === taskId);
    if (!task) return { state: next, task: null, retried: 0 };
    let retried = 0;
    for (const item of task.items) {
        if (item.status === 'failed' || item.status === 'cancelled') {
            item.status = 'pending';
            item.error = null;
            item.finishedAt = null;
            retried += 1;
        }
    }
    if (retried > 0) {
        task.status = 'queued';
        task.cancelRequested = false;
        task.finishedAt = null;
        task.completed = task.items.filter((i) => i.status === 'succeeded').length;
        task.succeeded = task.completed;
        task.failed = 0;
    }
    return { state: next, task, retried };
}

function withTimeout(promise, timeoutMs) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(
                () => reject(Object.assign(new Error('item-timeout'), { code: 'ITEM_TIMEOUT' })),
                timeoutMs
            );
        }),
    ]).finally(() => clearTimeout(timer));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 任务是否还有未处理项（分片续跑的游标即 pending 项本身）。 */
export function taskHasMore(task) {
    return (task?.items || []).some(
        (item) => item.status === 'pending' || item.status === 'running'
    );
}

// 重试只会重复烧子请求/时间的失败：单项超时、节点已不存在。
const NON_RETRYABLE_CODES = new Set(['ITEM_TIMEOUT', 'NODE_NOT_FOUND']);

/**
 * 本地执行任务。worker(item, task) 返回任意结果或抛错；
 * onProgress(task) 在每项完成后调用（调用方负责持久化进度）；
 * shouldCancel() 返回 true 时停止领取新项（已运行项自然结束）。
 *
 * options.maxItems：本请求只处理至多这么多 pending 项（分片），
 * 剩余项保持 pending、任务保持 running，由下一次请求（continue /
 * 队列重投）续跑——单请求子请求预算见 subrequest-budget.js。
 * 不传则跑完整批（仅限小任务/测试，线上入口必须传）。
 *
 * onProgress 抛错（KV 写失败/子请求耗尽）不算单项失败、不触发
 * 重跑 worker：旧实现把进度回填失败算进单项重试，最终整批抛错、
 * 任务永久停在 running。进度持久化失败只丢进度展示，片末由
 * 调用方再落一次盘。
 */
export async function runBatchTask(task, worker, options = {}) {
    const sleep = options.sleep || defaultSleep;
    const onProgress = options.onProgress || (() => {});
    const shouldCancel = options.shouldCancel || (() => task.cancelRequested === true);
    const reportProgress = async () => {
        try {
            await onProgress(task);
        } catch {
            /* 进度回填失败不拖垮检测本身 */
        }
    };
    task.status = 'running';
    task.startedAt = task.startedAt || new Date().toISOString();
    await reportProgress();

    const maxItems =
        Number.isFinite(options.maxItems) && options.maxItems > 0
            ? Math.floor(options.maxItems)
            : Infinity;
    const pending = task.items.filter((item) => item.status === 'pending').slice(0, maxItems);
    let cursor = 0;
    const runItem = async (item) => {
        item.status = 'running';
        let lastError = null;
        for (let attempt = 0; attempt <= task.maxRetries; attempt += 1) {
            item.attempts += 1;
            try {
                await withTimeout(
                    Promise.resolve().then(() => worker(item, task)),
                    task.timeoutMs
                );
                item.status = 'succeeded';
                item.error = null;
                item.finishedAt = new Date().toISOString();
                task.succeeded += 1;
                task.completed += 1;
                await reportProgress();
                return;
            } catch (error) {
                lastError = error;
                if (NON_RETRYABLE_CODES.has(error?.code)) break;
                if (attempt < task.maxRetries) await sleep(Math.min(5000, 500 * 2 ** attempt));
            }
        }
        item.status = 'failed';
        item.error = lastError?.code === 'ITEM_TIMEOUT' ? 'timeout' : 'check-failed';
        item.finishedAt = new Date().toISOString();
        task.failed += 1;
        task.completed += 1;
        await reportProgress();
    };

    const lanes = Array.from(
        { length: Math.min(task.concurrency, pending.length || 1) },
        async () => {
            for (;;) {
                // 同步领取再 await：旧写法先 await shouldCancel 再领，
                // 多 lane 在片尾会同时通过检查并领过界（item undefined）
                const index = cursor;
                cursor += 1;
                if (index >= pending.length) return;
                if (await shouldCancel()) return;
                await runItem(pending[index]);
            }
        }
    );
    await Promise.all(lanes);

    const cancelled = await shouldCancel();
    if (cancelled) {
        for (const item of task.items) {
            if (item.status === 'pending') item.status = 'cancelled';
        }
        task.status = 'cancelled';
        task.finishedAt = new Date().toISOString();
    } else if (taskHasMore(task)) {
        // 本片跑完但还有 pending：保持 running 等续跑，不写 finishedAt
        task.status = 'running';
        task.finishedAt = null;
    } else {
        task.status =
            task.failed > 0 && task.succeeded === 0 && task.total > 0 ? 'failed' : 'completed';
        task.finishedAt = new Date().toISOString();
    }
    await reportProgress();
    return task;
}

/** 检测缓存键：类型 + 节点指纹（配置变化→指纹变化→自动失效）。 */
export function inspectionCacheKey(type, fingerprint) {
    return `misub_inspection_cache_v1:${type}:${fingerprint}`;
}

export function ipIntelCacheKey(ip) {
    return `misub_ip_intel_cache_v1:${String(ip || '').toLowerCase()}`;
}

export function isCacheFresh(entry, ttlSeconds, now = Date.now()) {
    if (!entry || typeof entry !== 'object') return false;
    if (!ttlSeconds || ttlSeconds <= 0) return false;
    const cachedAt = Number(entry.cachedAt) || Date.parse(entry.cachedAt || '');
    if (!Number.isFinite(cachedAt)) return false;
    return now - cachedAt < ttlSeconds * 1000;
}

/**
 * Queues 可选入队：绑定 env.MISUB_INSPECTION_QUEUE 存在且有 send 时入队，
 * 否则返回 {queued:false, reason:'queue-not-bound'} 由调用方本地执行。
 * 消息只含 taskId/type，不含节点凭据；重复投递由任务状态机幂等处理
 * （已完成项不重跑，见 retryTask/runBatchTask 的 pending 过滤）。
 */
export async function enqueueBatchTask(env, task) {
    const queue = env?.MISUB_INSPECTION_QUEUE;
    if (!queue || typeof queue.send !== 'function') {
        return { queued: false, reason: 'queue-not-bound' };
    }
    await queue.send({ taskId: task.id, type: task.type });
    return { queued: true, reason: 'queued' };
}
