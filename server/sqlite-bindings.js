/**
 * Linux 部署的存储绑定：用一个 SQLite 文件同时模拟 Cloudflare KV 与 D1。
 *
 * - KV 绑定（env.MISUB_KV）：get/put/delete/list，支持 expirationTtl/expiration，
 *   数据落在 __misub_kv 表，与 D1 的业务表同库不同表，互不干扰。
 * - D1 绑定（env.MISUB_DB）：prepare/bind/first/all/run/batch/raw，
 *   SQL 直接跑在同一个 SQLite 上（D1 本身就是 SQLite 方言，业务 SQL 无需改）。
 *
 * 这样 functions/ 里的业务代码零改动：storageType=kv 走 KV 表，
 * storageType=d1 走 subscriptions/profiles/settings 等表，双写也照常。
 * 使用 Node 内置 node:sqlite（Node >= 22.5），无新增依赖。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDatabase(dbPath) {
    if (dbPath !== ':memory:') {
        mkdirSync(dirname(dbPath), { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(`CREATE TABLE IF NOT EXISTS __misub_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER
    );`);
    return db;
}

function normalizeParam(value) {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    return value;
}

class SqliteD1Statement {
    constructor(db, sql, params = []) {
        this.db = db;
        this.sql = sql;
        this.params = params;
    }

    bind(...params) {
        return new SqliteD1Statement(this.db, this.sql, params.map(normalizeParam));
    }

    async first(column) {
        const row = this.db.prepare(this.sql).get(...this.params);
        if (!row) return null;
        const plain = { ...row };
        return column ? (plain[column] ?? null) : plain;
    }

    async all() {
        const rows = this.db.prepare(this.sql).all(...this.params);
        return {
            results: rows.map((row) => ({ ...row })),
            success: true,
            meta: { rows_read: rows.length, rows_written: 0 },
        };
    }

    async raw() {
        const stmt = this.db.prepare(this.sql);
        stmt.setReturnArrays(true);
        return stmt.all(...this.params).map((row) => [...row]);
    }

    runSync() {
        const info = this.db.prepare(this.sql).run(...this.params);
        return {
            success: true,
            meta: {
                changes: Number(info.changes),
                last_row_id: Number(info.lastInsertRowid),
                rows_read: 0,
                rows_written: Number(info.changes),
            },
        };
    }

    async run() {
        return this.runSync();
    }
}

export function createD1Binding(db) {
    return {
        prepare(sql) {
            return new SqliteD1Statement(db, sql);
        },
        async batch(statements) {
            db.exec('BEGIN');
            try {
                const results = statements.map((statement) => statement.runSync());
                db.exec('COMMIT');
                return results;
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        },
        async exec(sql) {
            db.exec(sql);
            return { count: 1, duration: 0 };
        },
    };
}

export function createKvBinding(db) {
    const getStmt = () =>
        db.prepare('SELECT value, expires_at FROM __misub_kv WHERE key = ?');
    const pruneExpired = (key) =>
        db.prepare('DELETE FROM __misub_kv WHERE key = ?').run(key);

    return {
        async get(key, options) {
            const row = getStmt().get(key);
            if (!row) return null;
            if (row.expires_at && row.expires_at <= Date.now()) {
                pruneExpired(key);
                return null;
            }
            const type = typeof options === 'string' ? options : options?.type;
            if (type === 'json') {
                try {
                    return JSON.parse(row.value);
                } catch {
                    return null;
                }
            }
            if (type === 'arrayBuffer') {
                return new TextEncoder().encode(row.value).buffer;
            }
            return row.value;
        },

        async put(key, value, options = {}) {
            let expiresAt = null;
            if (options?.expirationTtl) {
                expiresAt = Date.now() + Number(options.expirationTtl) * 1000;
            } else if (options?.expiration) {
                expiresAt = Number(options.expiration) * 1000;
            }
            const text =
                typeof value === 'string' ? value : new TextDecoder().decode(value);
            db.prepare(
                `INSERT INTO __misub_kv (key, value, expires_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                     expires_at = excluded.expires_at`
            ).run(key, text, expiresAt);
        },

        async delete(key) {
            pruneExpired(key);
        },

        async list(options = {}) {
            const prefix = options?.prefix || '';
            const limit = Math.min(Number(options?.limit) || 1000, 1000);
            const now = Date.now();
            db.prepare(
                'DELETE FROM __misub_kv WHERE expires_at IS NOT NULL AND expires_at <= ?'
            ).run(now);
            const rows = db
                .prepare(
                    `SELECT key, expires_at FROM __misub_kv
                     WHERE key >= ? AND key < ? ORDER BY key LIMIT ?`
                )
                .all(prefix, prefix + '\uffff', limit + 1);
            const complete = rows.length <= limit;
            const page = complete ? rows : rows.slice(0, limit);
            return {
                keys: page.map((row) => ({
                    name: row.key,
                    ...(row.expires_at
                        ? { expiration: Math.floor(row.expires_at / 1000) }
                        : {}),
                })),
                list_complete: complete,
                ...(complete ? {} : { cursor: page[page.length - 1].key }),
            };
        },
    };
}

export function createSqliteBindings(dbPath) {
    const db = openDatabase(dbPath);
    return {
        db,
        MISUB_KV: createKvBinding(db),
        MISUB_DB: createD1Binding(db),
        close() {
            db.close();
        },
    };
}
