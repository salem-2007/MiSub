/**
 * 自动流程全砍、只留手动指令（2026-12-17 用户决定）：
 * 外部 /cron、请求顺带触发的到期刷新/回填/WebDAV 懒检查、
 * 保存顺带通知、下载计数落盘、检测自动排除全部停用；
 * 后台手动触发（/api/cron/trigger 等）保留。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (path) => readFileSync(resolve(rootDir, path), 'utf8');

describe('auto flows disabled, manual only', () => {
    it('外部 /cron（非手动）直接跳过，不刷新不写库', async () => {
        const { handleCronTrigger } = await import('../../functions/modules/notifications.js');
        const response = await handleCronTrigger({ MISUB_DB: {} });
        const payload = await response.json();
        expect(payload).toMatchObject({ success: true, skipped: true, reason: 'auto_disabled' });
    });

    it('手动触发仍走同一刷新实现', () => {
        const router = read('functions/modules/api-router.js');
        expect(router).toContain('handleCronTrigger(env, { manual: true })');
        const notifications = read('functions/modules/notifications.js');
        expect(notifications).toContain('options.manual !== true');
        // 手动刷新内的临期/流量通知保留
        expect(notifications).toContain('checkAndNotify(originalSub, settings, env)');
    });

    it('WebDAV 懒检查非手动不执行', async () => {
        const { maybeRunScheduledTasks } =
            await import('../../functions/modules/scheduled-task-runner.js');
        await expect(maybeRunScheduledTasks({ env: {} }, { source: 'admin-api' })).resolves.toEqual(
            { skipped: true, reason: 'auto_disabled' }
        );
        // 手动备份入口保留
        const router = read('functions/modules/api-router.js');
        expect(router).toContain("case '/backup/webdav/run':");
    });

    it('打开后台/拉订阅/预览不再顺带到期刷新与回填', () => {
        const apiHandler = read('functions/modules/api-handler.js');
        expect(apiHandler).not.toContain('maybeRefreshAllDueNodes');
        expect(apiHandler).not.toContain('maybeContinueBackfill');
        expect(apiHandler).not.toContain('maybeRunScheduledTasks');
        const mainHandler = read('functions/modules/subscription/main-handler.js');
        expect(mainHandler).not.toContain('maybeRefreshDueNodes');
        expect(mainHandler).not.toContain('maybeContinueBackfill');
        const profileHandler = read('functions/modules/subscription/profile-handler.js');
        expect(profileHandler).not.toContain('maybeRefreshDueNodes');
    });

    it('保存订阅不再自动发临期/流量通知', () => {
        const apiHandler = read('functions/modules/api-handler.js');
        expect(apiHandler).not.toContain('checkAndNotify');
    });

    it('检测后不再自动排除，手动排除入口保留', () => {
        const service = read('functions/modules/inspection/inspection-service.js');
        const autoExclude = service.slice(service.indexOf('async function maybeAutoExclude'));
        expect(autoExclude).toContain('自动流程已砍');
        expect(autoExclude.indexOf('return false;')).toBeLessThan(
            autoExclude.indexOf("scope !== 'real-proxy'")
        );
        const handler = read('functions/modules/inspection/inspection-handler.js');
        expect(handler).toContain('blacklist');
    });

    it('日志落盘大幅合并，手动审计不受限', () => {
        const logService = read('functions/services/log-service.js');
        expect(logService).toContain('SUCCESS_LOG_COOLDOWN_MS = 60 * 60 * 1000');
        expect(logService).toContain('ERROR_LOG_COOLDOWN_MS = 10 * 60 * 1000');
        expect(logService).toContain('MAX_PERSISTED_LOGS_PER_MINUTE = 2');
        // full 模式（TG 手动审计）仍直接落盘、手动查看/清空保留
        expect(logService).toContain("mode === 'full'");
        expect(logService).toContain('async getLogs(env)');
        expect(logService).toContain('async clearLogs(env, scope = {})');
    });
});
