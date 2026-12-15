
-- D1 节点持久化：每个「订阅 + 配置指纹」一条快照；仅 state=ready 参与订阅组输出
CREATE TABLE IF NOT EXISTS subscription_node_snapshots (
    subscription_id TEXT PRIMARY KEY,
    config_fingerprint TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    nodes_json TEXT NOT NULL DEFAULT '[]',
    node_count INTEGER NOT NULL DEFAULT 0,
    user_info_json TEXT,
    last_success_at DATETIME,
    last_attempt_at DATETIME,
    last_error TEXT,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 超大订阅的节点分片（单条订阅节点过多时按 256KB 切片）
CREATE TABLE IF NOT EXISTS subscription_node_snapshot_chunks (
    subscription_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    nodes_json TEXT NOT NULL,
    PRIMARY KEY (subscription_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_node_snapshot_chunks_sub ON subscription_node_snapshot_chunks(subscription_id);

CREATE INDEX IF NOT EXISTS idx_node_snapshots_refresh ON subscription_node_snapshots(last_success_at);

CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);


CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);


CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_updated_at ON subscriptions(updated_at);
CREATE INDEX IF NOT EXISTS idx_profiles_updated_at ON profiles(updated_at);
CREATE INDEX IF NOT EXISTS idx_settings_updated_at ON settings(updated_at);

-- ============================================================
-- 节点检测/黑名单（可选预留表，当前运行时不依赖）
-- 现行实现复用 settings 表业务键（misub_node_blacklist_v1 等，
-- 见 docs/NODE-INSPECTION.md 第 10 节）；将来切专用表时执行以下 DDL，
-- 数据按 fingerprint 从业务键迁移。所有表均不存节点凭据。
-- ============================================================
CREATE TABLE IF NOT EXISTS node_blacklist (
    fingerprint TEXT PRIMARY KEY,
    name TEXT,
    protocol TEXT,
    server TEXT,
    port INTEGER,
    origin TEXT,
    actor TEXT,
    source_id TEXT,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'excluded',
    excluded_at DATETIME,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_node_blacklist_source ON node_blacklist(source_id);

CREATE TABLE IF NOT EXISTS node_inspection_state (
    fingerprint TEXT PRIMARY KEY,
    availability_status TEXT NOT NULL DEFAULT 'not-checked',
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    entry_json TEXT,
    exit_json TEXT,
    streaming_json TEXT,
    latency_ms INTEGER,
    disabled INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_node_inspection_status ON node_inspection_state(availability_status);

CREATE TABLE IF NOT EXISTS node_inspection_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    failure_type TEXT,
    latency_ms INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_node_inspection_history_fp ON node_inspection_history(fingerprint, created_at);

CREATE TABLE IF NOT EXISTS node_refresh_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subscription_id TEXT,
    summary_json TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_node_refresh_history_sub ON node_refresh_history(subscription_id, created_at);

CREATE TABLE IF NOT EXISTS inspection_tasks (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    task_json TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_inspection_tasks_status ON inspection_tasks(status);
